import type { OperatorMethodInput, OperatorMethodOutput } from './foundation-client-types.js';
import type { OperatorMethodId } from './operator-method-ids.js';

/**
 * GENERATED. Do not edit. Regenerate with `bun run refresh:contracts`.
 *
 * The mechanical transport layer for the webui facade (products/webui/src/lib/goodvibes.ts),
 * emitted from the operator contract by packages/engine/scripts/generate-webui-facade.ts. The
 * webui keeps its ergonomic wrappers (route interpolation, per-family typed
 * call sites) hand-written on top of these generated primitives.
 *
 * Contract product version: 3.11.1
 * Methods: 696 total, 550 REST-routed, 146 ws-only invoke.
 */

export type WebuiHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface WebuiRouteDefinition {
  readonly method: WebuiHttpMethod;
  /** May contain {param} placeholders folded in from the method input. */
  readonly path: string;
}

/** How a method is reached over the wire. */
export type WebuiMethodDisposition = 'rest' | 'ws-invoke';

/** One generated bridge sample: schema-valid input and output for a method. */
export interface WebuiMethodSample {
  readonly input: unknown;
  readonly output: unknown;
}

/**
 * Every operator method that advertises a plain-REST http binding, keyed by
 * method id. The webui derives its EXTRA_METHOD_ROUTES from this by removing
 * the ids its pinned browser engine route maps already cover.
 */
export const WEBUI_METHOD_ROUTES: Readonly<Record<string, WebuiRouteDefinition>> = {
  "accounts.snapshot": {
    "method": "GET",
    "path": "/api/accounts"
  },
  "approvals.approve": {
    "method": "POST",
    "path": "/api/approvals/{approvalId}/approve"
  },
  "approvals.cancel": {
    "method": "POST",
    "path": "/api/approvals/{approvalId}/cancel"
  },
  "approvals.claim": {
    "method": "POST",
    "path": "/api/approvals/{approvalId}/claim"
  },
  "approvals.deny": {
    "method": "POST",
    "path": "/api/approvals/{approvalId}/deny"
  },
  "approvals.list": {
    "method": "GET",
    "path": "/api/approvals"
  },
  "artifacts.content.get": {
    "method": "GET",
    "path": "/api/artifacts/{artifactId}/content"
  },
  "artifacts.create": {
    "method": "POST",
    "path": "/api/artifacts"
  },
  "artifacts.get": {
    "method": "GET",
    "path": "/api/artifacts/{artifactId}"
  },
  "artifacts.list": {
    "method": "GET",
    "path": "/api/artifacts"
  },
  "local_auth.bootstrap.delete": {
    "method": "DELETE",
    "path": "/api/local-auth/bootstrap-file"
  },
  "local_auth.sessions.delete": {
    "method": "DELETE",
    "path": "/api/local-auth/sessions/{sessionId}"
  },
  "local_auth.status": {
    "method": "GET",
    "path": "/api/local-auth"
  },
  "local_auth.users.create": {
    "method": "POST",
    "path": "/api/local-auth/users"
  },
  "local_auth.users.delete": {
    "method": "DELETE",
    "path": "/api/local-auth/users/{username}"
  },
  "local_auth.users.password.rotate": {
    "method": "POST",
    "path": "/api/local-auth/users/{username}/password"
  },
  "local_auth.users.scopes.set": {
    "method": "POST",
    "path": "/api/local-auth/users/{username}/scopes"
  },
  "authority.status": {
    "method": "GET",
    "path": "/api/authority/status"
  },
  "automation.heartbeat.list": {
    "method": "GET",
    "path": "/api/automation/heartbeat"
  },
  "automation.heartbeat.run": {
    "method": "POST",
    "path": "/api/automation/heartbeat"
  },
  "automation.integration.snapshot": {
    "method": "GET",
    "path": "/api/automation"
  },
  "automation.jobs.create": {
    "method": "POST",
    "path": "/api/automation/jobs"
  },
  "automation.jobs.delete": {
    "method": "DELETE",
    "path": "/api/automation/jobs/{jobId}"
  },
  "automation.jobs.disable": {
    "method": "POST",
    "path": "/api/automation/jobs/{jobId}/disable"
  },
  "automation.jobs.enable": {
    "method": "POST",
    "path": "/api/automation/jobs/{jobId}/enable"
  },
  "automation.jobs.list": {
    "method": "GET",
    "path": "/api/automation/jobs"
  },
  "automation.jobs.run": {
    "method": "POST",
    "path": "/api/automation/jobs/{jobId}/run"
  },
  "automation.jobs.update": {
    "method": "PATCH",
    "path": "/api/automation/jobs/{jobId}"
  },
  "automation.runs.cancel": {
    "method": "POST",
    "path": "/api/automation/runs/{runId}/cancel"
  },
  "automation.runs.get": {
    "method": "GET",
    "path": "/api/automation/runs/{runId}"
  },
  "automation.runs.list": {
    "method": "GET",
    "path": "/api/automation/runs"
  },
  "automation.runs.retry": {
    "method": "POST",
    "path": "/api/automation/runs/{runId}/retry"
  },
  "automation.schedules.create": {
    "method": "POST",
    "path": "/api/automation/schedules"
  },
  "automation.schedules.delete": {
    "method": "DELETE",
    "path": "/api/automation/schedules/{scheduleId}"
  },
  "automation.schedules.list": {
    "method": "GET",
    "path": "/api/automation/schedules"
  },
  "automation.schedules.pause": {
    "method": "POST",
    "path": "/api/automation/schedules/{scheduleId}/pause"
  },
  "automation.schedules.resume": {
    "method": "POST",
    "path": "/api/automation/schedules/{scheduleId}/resume"
  },
  "automation.schedules.run": {
    "method": "POST",
    "path": "/api/automation/schedules/{scheduleId}/run"
  },
  "batch.jobs.cancel": {
    "method": "POST",
    "path": "/api/batch/jobs/{jobId}/cancel"
  },
  "batch.jobs.create": {
    "method": "POST",
    "path": "/api/batch/jobs"
  },
  "batch.jobs.get": {
    "method": "GET",
    "path": "/api/batch/jobs/{jobId}"
  },
  "batch.jobs.list": {
    "method": "GET",
    "path": "/api/batch/jobs"
  },
  "batch.providerBatches.cancel": {
    "method": "POST",
    "path": "/api/batch/provider-batches/{providerBatchId}/cancel"
  },
  "batch.run": {
    "method": "POST",
    "path": "/api/batch/tick"
  },
  "batch.runtime.get": {
    "method": "GET",
    "path": "/api/batch/runtime"
  },
  "browser.click": {
    "method": "POST",
    "path": "/api/browser/click"
  },
  "browser.extract": {
    "method": "POST",
    "path": "/api/browser/extract"
  },
  "browser.history.back": {
    "method": "POST",
    "path": "/api/browser/history/back"
  },
  "browser.history.forward": {
    "method": "POST",
    "path": "/api/browser/history/forward"
  },
  "browser.navigate": {
    "method": "POST",
    "path": "/api/browser/navigate"
  },
  "browser.press": {
    "method": "POST",
    "path": "/api/browser/press"
  },
  "browser.provision": {
    "method": "POST",
    "path": "/api/browser/provision"
  },
  "browser.readText": {
    "method": "POST",
    "path": "/api/browser/read-text"
  },
  "browser.screenshot": {
    "method": "POST",
    "path": "/api/browser/screenshot"
  },
  "browser.scroll": {
    "method": "POST",
    "path": "/api/browser/scroll"
  },
  "browser.select": {
    "method": "POST",
    "path": "/api/browser/select"
  },
  "browser.sessions.attach": {
    "method": "POST",
    "path": "/api/browser/sessions/attach"
  },
  "browser.sessions.close": {
    "method": "POST",
    "path": "/api/browser/sessions/close"
  },
  "browser.sessions.launch": {
    "method": "POST",
    "path": "/api/browser/sessions/launch"
  },
  "browser.sessions.list": {
    "method": "GET",
    "path": "/api/browser/sessions"
  },
  "browser.sessions.release": {
    "method": "POST",
    "path": "/api/browser/sessions/release"
  },
  "browser.snapshot": {
    "method": "POST",
    "path": "/api/browser/snapshot"
  },
  "browser.status": {
    "method": "GET",
    "path": "/api/browser/status"
  },
  "browser.tabs.close": {
    "method": "POST",
    "path": "/api/browser/tabs/close"
  },
  "browser.tabs.create": {
    "method": "POST",
    "path": "/api/browser/tabs"
  },
  "browser.tabs.list": {
    "method": "GET",
    "path": "/api/browser/tabs"
  },
  "browser.tabs.switch": {
    "method": "POST",
    "path": "/api/browser/tabs/switch"
  },
  "browser.type": {
    "method": "POST",
    "path": "/api/browser/type"
  },
  "browser.waitFor": {
    "method": "POST",
    "path": "/api/browser/wait-for"
  },
  "calendar.calendars.list": {
    "method": "GET",
    "path": "/api/calendar/calendars"
  },
  "calendar.events.create": {
    "method": "POST",
    "path": "/api/calendar/events"
  },
  "calendar.events.delete": {
    "method": "DELETE",
    "path": "/api/calendar/events/{eventId}"
  },
  "calendar.events.get": {
    "method": "GET",
    "path": "/api/calendar/events/{eventId}"
  },
  "calendar.events.list": {
    "method": "GET",
    "path": "/api/calendar/events"
  },
  "calendar.events.update": {
    "method": "PATCH",
    "path": "/api/calendar/events/{eventId}"
  },
  "calendar.ics.export": {
    "method": "GET",
    "path": "/api/calendar/ics/export"
  },
  "calendar.ics.import": {
    "method": "POST",
    "path": "/api/calendar/ics/import"
  },
  "channels.accounts.action.default": {
    "method": "POST",
    "path": "/api/channels/accounts/{surface}/actions/{action}"
  },
  "channels.accounts.action.named": {
    "method": "POST",
    "path": "/api/channels/accounts/{surface}/{accountId}/actions/{action}"
  },
  "channels.accounts.get": {
    "method": "GET",
    "path": "/api/channels/accounts/{surface}/{accountId}"
  },
  "channels.accounts.list": {
    "method": "GET",
    "path": "/api/channels/accounts"
  },
  "channels.accounts.surface.list": {
    "method": "GET",
    "path": "/api/channels/accounts/{surface}"
  },
  "channels.actions.invoke": {
    "method": "POST",
    "path": "/api/channels/actions/{surface}/{actionId}"
  },
  "channels.actions.list": {
    "method": "GET",
    "path": "/api/channels/actions"
  },
  "channels.actions.surface.list": {
    "method": "GET",
    "path": "/api/channels/actions/{surface}"
  },
  "channels.agent_tools.list": {
    "method": "GET",
    "path": "/api/channels/agent-tools"
  },
  "channels.agent_tools.surface.list": {
    "method": "GET",
    "path": "/api/channels/agent-tools/{surface}"
  },
  "channels.allowlist.edit": {
    "method": "POST",
    "path": "/api/channels/allowlist/{surface}/edit"
  },
  "channels.allowlist.resolve": {
    "method": "POST",
    "path": "/api/channels/allowlist/{surface}/resolve"
  },
  "channels.authorize": {
    "method": "POST",
    "path": "/api/channels/authorize/{surface}"
  },
  "channels.capabilities.list": {
    "method": "GET",
    "path": "/api/channels/capabilities"
  },
  "channels.capabilities.surface.list": {
    "method": "GET",
    "path": "/api/channels/capabilities/{surface}"
  },
  "channels.directory.query": {
    "method": "GET",
    "path": "/api/channels/directory/{surface}"
  },
  "channels.doctor.get": {
    "method": "GET",
    "path": "/api/channels/doctor/{surface}"
  },
  "channels.drafts.delete": {
    "method": "DELETE",
    "path": "/api/channels/drafts/{draftId}"
  },
  "channels.drafts.get": {
    "method": "GET",
    "path": "/api/channels/drafts/{draftId}"
  },
  "channels.drafts.list": {
    "method": "GET",
    "path": "/api/channels/drafts"
  },
  "channels.drafts.save": {
    "method": "POST",
    "path": "/api/channels/drafts"
  },
  "channels.inbox.applyLabels": {
    "method": "POST",
    "path": "/api/channels/inbox/labels"
  },
  "channels.inbox.list": {
    "method": "GET",
    "path": "/api/channels/inbox"
  },
  "channels.inbox.triage": {
    "method": "POST",
    "path": "/api/channels/inbox/triage"
  },
  "channels.lifecycle.get": {
    "method": "GET",
    "path": "/api/channels/lifecycle/{surface}"
  },
  "channels.policies.audit": {
    "method": "GET",
    "path": "/api/channels/policies/audit"
  },
  "channels.policies.list": {
    "method": "GET",
    "path": "/api/channels/policies"
  },
  "channels.policies.update": {
    "method": "POST",
    "path": "/api/channels/policies/{surface}"
  },
  "channels.profiles.delete": {
    "method": "DELETE",
    "path": "/api/channels/profiles/{surfaceKind}"
  },
  "channels.profiles.get": {
    "method": "GET",
    "path": "/api/channels/profiles/{surfaceKind}"
  },
  "channels.profiles.list": {
    "method": "GET",
    "path": "/api/channels/profiles"
  },
  "channels.profiles.set": {
    "method": "POST",
    "path": "/api/channels/profiles"
  },
  "channels.repairs.list": {
    "method": "GET",
    "path": "/api/channels/repair-actions/{surface}"
  },
  "channels.routing.assign": {
    "method": "POST",
    "path": "/api/channels/routing"
  },
  "channels.routing.delete": {
    "method": "DELETE",
    "path": "/api/channels/routing/{assignmentId}"
  },
  "channels.routing.list": {
    "method": "GET",
    "path": "/api/channels/routing"
  },
  "channels.setup.get": {
    "method": "GET",
    "path": "/api/channels/setup/{surface}"
  },
  "channels.status": {
    "method": "GET",
    "path": "/api/channels/status"
  },
  "channels.targets.resolve": {
    "method": "POST",
    "path": "/api/channels/targets/{surface}/resolve"
  },
  "channels.tools.invoke": {
    "method": "POST",
    "path": "/api/channels/tools/{surface}/{toolId}"
  },
  "channels.tools.list": {
    "method": "GET",
    "path": "/api/channels/tools"
  },
  "channels.tools.surface.list": {
    "method": "GET",
    "path": "/api/channels/tools/{surface}"
  },
  "homeassistant.conversation.cancel": {
    "method": "POST",
    "path": "/api/homeassistant/conversation/cancel"
  },
  "homeassistant.conversation.health": {
    "method": "GET",
    "path": "/api/homeassistant/health"
  },
  "homeassistant.conversation.stream": {
    "method": "POST",
    "path": "/api/homeassistant/conversation/stream"
  },
  "homeassistant.conversation.submit": {
    "method": "POST",
    "path": "/api/homeassistant/conversation"
  },
  "checkin.config.get": {
    "method": "GET",
    "path": "/api/checkin/config"
  },
  "checkin.config.set": {
    "method": "POST",
    "path": "/api/checkin/config"
  },
  "checkin.receipts.list": {
    "method": "GET",
    "path": "/api/checkin/receipts"
  },
  "checkin.run": {
    "method": "POST",
    "path": "/api/checkin/run"
  },
  "ci.status": {
    "method": "POST",
    "path": "/api/ci/status"
  },
  "ci.watches.create": {
    "method": "POST",
    "path": "/api/ci/watches"
  },
  "ci.watches.delete": {
    "method": "DELETE",
    "path": "/api/ci/watches/{watchId}"
  },
  "ci.watches.list": {
    "method": "GET",
    "path": "/api/ci/watches"
  },
  "ci.watches.run": {
    "method": "POST",
    "path": "/api/ci/watches/{watchId}/run"
  },
  "cloudflare.credentials.verify": {
    "method": "POST",
    "path": "/api/cloudflare/validate"
  },
  "cloudflare.disable": {
    "method": "POST",
    "path": "/api/cloudflare/disable"
  },
  "cloudflare.provision": {
    "method": "POST",
    "path": "/api/cloudflare/provision"
  },
  "cloudflare.resources.list": {
    "method": "POST",
    "path": "/api/cloudflare/discover"
  },
  "cloudflare.status": {
    "method": "GET",
    "path": "/api/cloudflare/status"
  },
  "cloudflare.token.create": {
    "method": "POST",
    "path": "/api/cloudflare/token/create"
  },
  "cloudflare.token.requirements.get": {
    "method": "POST",
    "path": "/api/cloudflare/token/requirements"
  },
  "cloudflare.worker.verify": {
    "method": "POST",
    "path": "/api/cloudflare/verify"
  },
  "companion.chat.attachments.remove": {
    "method": "DELETE",
    "path": "/api/companion/chat/sessions/{sessionId}/messages/{messageId}/attachments/{artifactId}"
  },
  "companion.chat.branches.switch": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/branches/switch"
  },
  "companion.chat.events.stream": {
    "method": "GET",
    "path": "/api/companion/chat/sessions/{sessionId}/events"
  },
  "companion.chat.messages.create": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/messages"
  },
  "companion.chat.messages.edit": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/messages/edit"
  },
  "companion.chat.messages.list": {
    "method": "GET",
    "path": "/api/companion/chat/sessions/{sessionId}/messages"
  },
  "companion.chat.messages.retry": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/messages/retry"
  },
  "companion.chat.messages.search": {
    "method": "GET",
    "path": "/api/companion/chat/messages/search"
  },
  "companion.chat.messages.steer": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/messages/steer"
  },
  "companion.chat.queuedMessages.delete": {
    "method": "DELETE",
    "path": "/api/companion/chat/sessions/{sessionId}/queued-messages/{messageId}"
  },
  "companion.chat.queuedMessages.edit": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/queued-messages/{messageId}"
  },
  "companion.chat.queuedMessages.list": {
    "method": "GET",
    "path": "/api/companion/chat/sessions/{sessionId}/queued-messages"
  },
  "companion.chat.sessions.close": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/close"
  },
  "companion.chat.sessions.create": {
    "method": "POST",
    "path": "/api/companion/chat/sessions"
  },
  "companion.chat.sessions.delete": {
    "method": "DELETE",
    "path": "/api/companion/chat/sessions/{sessionId}"
  },
  "companion.chat.sessions.get": {
    "method": "GET",
    "path": "/api/companion/chat/sessions/{sessionId}"
  },
  "companion.chat.sessions.list": {
    "method": "GET",
    "path": "/api/companion/chat/sessions"
  },
  "companion.chat.sessions.reopen": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/reopen"
  },
  "companion.chat.sessions.update": {
    "method": "PATCH",
    "path": "/api/companion/chat/sessions/{sessionId}"
  },
  "companion.chat.turns.cancel": {
    "method": "POST",
    "path": "/api/companion/chat/sessions/{sessionId}/turns/cancel"
  },
  "config.get": {
    "method": "GET",
    "path": "/config"
  },
  "config.reset": {
    "method": "POST",
    "path": "/config/reset"
  },
  "config.set": {
    "method": "POST",
    "path": "/config"
  },
  "config.setMany": {
    "method": "POST",
    "path": "/config/many"
  },
  "credentials.get": {
    "method": "GET",
    "path": "/config/credentials"
  },
  "continuity.snapshot": {
    "method": "GET",
    "path": "/api/continuity"
  },
  "contracts.cancel": {
    "method": "POST",
    "path": "/api/contracts/{contractId}/cancel"
  },
  "contracts.get": {
    "method": "GET",
    "path": "/api/contracts/{contractId}"
  },
  "contracts.list": {
    "method": "GET",
    "path": "/api/contracts"
  },
  "contracts.reply": {
    "method": "POST",
    "path": "/api/contracts/{contractId}/reply"
  },
  "contracts.start": {
    "method": "POST",
    "path": "/api/contracts"
  },
  "control.auth.current": {
    "method": "GET",
    "path": "/api/control-plane/auth"
  },
  "control.auth.login": {
    "method": "POST",
    "path": "/login"
  },
  "control.auth.logout": {
    "method": "POST",
    "path": "/logout"
  },
  "control.clients.list": {
    "method": "GET",
    "path": "/api/control-plane/clients"
  },
  "control.contract": {
    "method": "GET",
    "path": "/api/control-plane/contract"
  },
  "control.events.catalog": {
    "method": "GET",
    "path": "/api/control-plane/events/catalog"
  },
  "control.events.stream": {
    "method": "GET",
    "path": "/api/control-plane/events"
  },
  "control.messages.list": {
    "method": "GET",
    "path": "/api/control-plane/messages"
  },
  "control.methods.get": {
    "method": "GET",
    "path": "/api/control-plane/methods/{methodId}"
  },
  "control.methods.list": {
    "method": "GET",
    "path": "/api/control-plane/methods"
  },
  "control.snapshot": {
    "method": "GET",
    "path": "/api/control-plane"
  },
  "control.status": {
    "method": "GET",
    "path": "/status"
  },
  "control.web": {
    "method": "GET",
    "path": "/api/control-plane/web"
  },
  "deliveries.get": {
    "method": "GET",
    "path": "/api/deliveries/{deliveryId}"
  },
  "deliveries.list": {
    "method": "GET",
    "path": "/api/deliveries"
  },
  "email.draft.create": {
    "method": "POST",
    "path": "/api/email/drafts"
  },
  "email.inbox.list": {
    "method": "GET",
    "path": "/api/email/inbox"
  },
  "email.inbox.read": {
    "method": "GET",
    "path": "/api/email/inbox/{uid}"
  },
  "email.send": {
    "method": "POST",
    "path": "/api/email/send"
  },
  "fleet.graph.get": {
    "method": "GET",
    "path": "/api/fleet/workstreams/{workstreamId}/graph"
  },
  "health.snapshot": {
    "method": "GET",
    "path": "/api/health"
  },
  "ops.memory.get": {
    "method": "GET",
    "path": "/api/ops/memory"
  },
  "power.keepAwake.set": {
    "method": "POST",
    "path": "/api/power/keep-awake"
  },
  "power.status.get": {
    "method": "GET",
    "path": "/api/power/status"
  },
  "runtime.state.get": {
    "method": "GET",
    "path": "/api/runtime/state"
  },
  "voice.local.install": {
    "method": "POST",
    "path": "/api/voice/local/install"
  },
  "voice.local.status": {
    "method": "GET",
    "path": "/api/voice/local/status"
  },
  "voice.setup": {
    "method": "POST",
    "path": "/api/voice/setup"
  },
  "voice.wake.model.get": {
    "method": "GET",
    "path": "/api/voice/wake/model"
  },
  "voice.wake.provision": {
    "method": "POST",
    "path": "/api/voice/wake/provision"
  },
  "voice.wake.status": {
    "method": "GET",
    "path": "/api/voice/wake/status"
  },
  "inbound.telegram.cancel": {
    "method": "POST",
    "path": "/api/inbound/telegram/cancel"
  },
  "inbound.telegram.configure": {
    "method": "POST",
    "path": "/api/inbound/telegram/configure"
  },
  "inbound.telegram.decide": {
    "method": "POST",
    "path": "/api/inbound/telegram/decide"
  },
  "inbound.telegram.list": {
    "method": "POST",
    "path": "/api/inbound/telegram/list"
  },
  "inbound.telegram.read": {
    "method": "POST",
    "path": "/api/inbound/telegram/read"
  },
  "inbound.telegram.release": {
    "method": "POST",
    "path": "/api/inbound/telegram/release"
  },
  "inbound.telegram.revoke": {
    "method": "POST",
    "path": "/api/inbound/telegram/revoke"
  },
  "inbound.telegram.status": {
    "method": "POST",
    "path": "/api/inbound/telegram/status"
  },
  "intelligence.snapshot": {
    "method": "GET",
    "path": "/api/intelligence"
  },
  "judgment.battery.run": {
    "method": "POST",
    "path": "/api/judgment/batteries/run"
  },
  "homeassistant.homeGraph.askHomeGraph": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/ask"
  },
  "homeassistant.homeGraph.browse": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/browse"
  },
  "homeassistant.homeGraph.export": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/export"
  },
  "homeassistant.homeGraph.generateHomeGraphPacket": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/packet"
  },
  "homeassistant.homeGraph.generateRoomPage": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/room-page"
  },
  "homeassistant.homeGraph.import": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/import"
  },
  "homeassistant.homeGraph.ingestHomeGraphArtifact": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/ingest/artifact"
  },
  "homeassistant.homeGraph.ingestHomeGraphNote": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/ingest/note"
  },
  "homeassistant.homeGraph.ingestHomeGraphUrl": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/ingest/url"
  },
  "homeassistant.homeGraph.linkHomeGraphKnowledge": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/link"
  },
  "homeassistant.homeGraph.listHomeGraphIssues": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/issues"
  },
  "homeassistant.homeGraph.map": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/map"
  },
  "homeassistant.homeGraph.pages.list": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/pages"
  },
  "homeassistant.homeGraph.refinement.run": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/refinement/run"
  },
  "homeassistant.homeGraph.refinement.task.cancel": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/refinement/tasks/{id}/cancel"
  },
  "homeassistant.homeGraph.refinement.task.get": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/refinement/tasks/{id}"
  },
  "homeassistant.homeGraph.refinement.tasks.list": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/refinement/tasks"
  },
  "homeassistant.homeGraph.refreshDevicePassport": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/device-passport"
  },
  "homeassistant.homeGraph.reindex": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/reindex"
  },
  "homeassistant.homeGraph.reset": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/reset"
  },
  "homeassistant.homeGraph.reviewHomeGraphFact": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/facts/review"
  },
  "homeassistant.homeGraph.sources.list": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/sources"
  },
  "homeassistant.homeGraph.status": {
    "method": "GET",
    "path": "/api/homeassistant/home-graph/status"
  },
  "homeassistant.homeGraph.syncHomeGraph": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/sync"
  },
  "homeassistant.homeGraph.unlinkHomeGraphKnowledge": {
    "method": "POST",
    "path": "/api/homeassistant/home-graph/unlink"
  },
  "knowledge.ask": {
    "method": "POST",
    "path": "/api/knowledge/ask"
  },
  "knowledge.candidate.decide": {
    "method": "POST",
    "path": "/api/knowledge/candidates/{id}/decide"
  },
  "knowledge.candidate.get": {
    "method": "GET",
    "path": "/api/knowledge/candidates/{id}"
  },
  "knowledge.candidates.list": {
    "method": "GET",
    "path": "/api/knowledge/candidates"
  },
  "knowledge.connector.doctor": {
    "method": "GET",
    "path": "/api/knowledge/connectors/{id}/doctor"
  },
  "knowledge.connector.get": {
    "method": "GET",
    "path": "/api/knowledge/connectors/{id}"
  },
  "knowledge.connectors.list": {
    "method": "GET",
    "path": "/api/knowledge/connectors"
  },
  "knowledge.extraction.get": {
    "method": "GET",
    "path": "/api/knowledge/extractions/{id}"
  },
  "knowledge.extractions.list": {
    "method": "GET",
    "path": "/api/knowledge/extractions"
  },
  "knowledge.graphql.mutate": {
    "method": "POST",
    "path": "/api/knowledge/graphql/mutate"
  },
  "knowledge.graphql.query": {
    "method": "POST",
    "path": "/api/knowledge/graphql"
  },
  "knowledge.graphql.schema": {
    "method": "GET",
    "path": "/api/knowledge/graphql/schema"
  },
  "knowledge.ingest.artifact": {
    "method": "POST",
    "path": "/api/knowledge/ingest/artifact"
  },
  "knowledge.ingest.bookmarks": {
    "method": "POST",
    "path": "/api/knowledge/ingest/bookmarks"
  },
  "knowledge.ingest.browserHistory": {
    "method": "POST",
    "path": "/api/knowledge/ingest/browser-history"
  },
  "knowledge.ingest.connector": {
    "method": "POST",
    "path": "/api/knowledge/ingest/connector"
  },
  "knowledge.ingest.url": {
    "method": "POST",
    "path": "/api/knowledge/ingest/url"
  },
  "knowledge.ingest.urls": {
    "method": "POST",
    "path": "/api/knowledge/ingest/urls"
  },
  "knowledge.issue.review": {
    "method": "POST",
    "path": "/api/knowledge/issues/{id}/review"
  },
  "knowledge.issues.list": {
    "method": "GET",
    "path": "/api/knowledge/issues"
  },
  "knowledge.item.get": {
    "method": "GET",
    "path": "/api/knowledge/items/{id}"
  },
  "knowledge.job-run.cancel": {
    "method": "POST",
    "path": "/api/knowledge/job-runs/{runId}/cancel"
  },
  "knowledge.job-runs.list": {
    "method": "GET",
    "path": "/api/knowledge/job-runs"
  },
  "knowledge.job.get": {
    "method": "GET",
    "path": "/api/knowledge/jobs/{jobId}"
  },
  "knowledge.job.run": {
    "method": "POST",
    "path": "/api/knowledge/jobs/{jobId}/run"
  },
  "knowledge.jobs.list": {
    "method": "GET",
    "path": "/api/knowledge/jobs"
  },
  "knowledge.lint": {
    "method": "POST",
    "path": "/api/knowledge/lint"
  },
  "knowledge.map": {
    "method": "GET",
    "path": "/api/knowledge/map"
  },
  "knowledge.nodes.list": {
    "method": "GET",
    "path": "/api/knowledge/nodes"
  },
  "knowledge.packet": {
    "method": "POST",
    "path": "/api/knowledge/packet"
  },
  "knowledge.projection.materialize": {
    "method": "POST",
    "path": "/api/knowledge/projections/materialize"
  },
  "knowledge.projection.render": {
    "method": "POST",
    "path": "/api/knowledge/projections/render"
  },
  "knowledge.projections.list": {
    "method": "GET",
    "path": "/api/knowledge/projections"
  },
  "knowledge.refinement.run": {
    "method": "POST",
    "path": "/api/knowledge/refinement/run"
  },
  "knowledge.refinement.task.cancel": {
    "method": "POST",
    "path": "/api/knowledge/refinement/tasks/{id}/cancel"
  },
  "knowledge.refinement.task.get": {
    "method": "GET",
    "path": "/api/knowledge/refinement/tasks/{id}"
  },
  "knowledge.refinement.tasks.list": {
    "method": "GET",
    "path": "/api/knowledge/refinement/tasks"
  },
  "knowledge.reindex": {
    "method": "POST",
    "path": "/api/knowledge/reindex"
  },
  "knowledge.report.get": {
    "method": "GET",
    "path": "/api/knowledge/reports/{id}"
  },
  "knowledge.reports.list": {
    "method": "GET",
    "path": "/api/knowledge/reports"
  },
  "knowledge.schedule.delete": {
    "method": "DELETE",
    "path": "/api/knowledge/schedules/{id}"
  },
  "knowledge.schedule.enable": {
    "method": "POST",
    "path": "/api/knowledge/schedules/{id}/enabled"
  },
  "knowledge.schedule.get": {
    "method": "GET",
    "path": "/api/knowledge/schedules/{id}"
  },
  "knowledge.schedule.save": {
    "method": "POST",
    "path": "/api/knowledge/schedules"
  },
  "knowledge.schedules.list": {
    "method": "GET",
    "path": "/api/knowledge/schedules"
  },
  "knowledge.search": {
    "method": "POST",
    "path": "/api/knowledge/search"
  },
  "knowledge.source.extraction.get": {
    "method": "GET",
    "path": "/api/knowledge/sources/{id}/extraction"
  },
  "knowledge.sources.list": {
    "method": "GET",
    "path": "/api/knowledge/sources"
  },
  "knowledge.status": {
    "method": "GET",
    "path": "/api/knowledge/status"
  },
  "knowledge.usage.list": {
    "method": "GET",
    "path": "/api/knowledge/usage"
  },
  "projectPlanning.decisions.list": {
    "method": "GET",
    "path": "/api/projects/planning/decisions"
  },
  "projectPlanning.decisions.record": {
    "method": "POST",
    "path": "/api/projects/planning/decisions"
  },
  "projectPlanning.language.get": {
    "method": "GET",
    "path": "/api/projects/planning/language"
  },
  "projectPlanning.state.get": {
    "method": "GET",
    "path": "/api/projects/planning/state"
  },
  "projectPlanning.status": {
    "method": "GET",
    "path": "/api/projects/planning/status"
  },
  "projectPlanning.workPlan.clearCompleted": {
    "method": "POST",
    "path": "/api/projects/planning/work-plan/clear-completed"
  },
  "projectPlanning.workPlan.snapshot": {
    "method": "GET",
    "path": "/api/projects/planning/work-plan"
  },
  "projectPlanning.workPlan.task.create": {
    "method": "POST",
    "path": "/api/projects/planning/work-plan/tasks"
  },
  "projectPlanning.workPlan.task.delete": {
    "method": "DELETE",
    "path": "/api/projects/planning/work-plan/tasks/{taskId}"
  },
  "projectPlanning.workPlan.task.get": {
    "method": "GET",
    "path": "/api/projects/planning/work-plan/tasks/{taskId}"
  },
  "projectPlanning.workPlan.task.status": {
    "method": "POST",
    "path": "/api/projects/planning/work-plan/tasks/{taskId}/status"
  },
  "projectPlanning.workPlan.task.update": {
    "method": "PATCH",
    "path": "/api/projects/planning/work-plan/tasks/{taskId}"
  },
  "projectPlanning.workPlan.tasks.list": {
    "method": "GET",
    "path": "/api/projects/planning/work-plan/tasks"
  },
  "projectPlanning.workPlan.tasks.reorder": {
    "method": "POST",
    "path": "/api/projects/planning/work-plan/tasks/reorder"
  },
  "mcp.config.get": {
    "method": "GET",
    "path": "/api/mcp/config"
  },
  "mcp.servers.list": {
    "method": "GET",
    "path": "/api/mcp/servers"
  },
  "mcp.servers.oauth.authenticate": {
    "method": "POST",
    "path": "/api/mcp/servers/{serverName}/oauth/authenticate"
  },
  "mcp.servers.oauth.discovery.get": {
    "method": "GET",
    "path": "/api/mcp/servers/{serverName}/oauth/discovery"
  },
  "mcp.servers.quarantine.accept": {
    "method": "POST",
    "path": "/api/mcp/servers/{serverName}/accept-tools"
  },
  "mcp.servers.reload": {
    "method": "POST",
    "path": "/api/mcp/reload"
  },
  "mcp.servers.remove": {
    "method": "DELETE",
    "path": "/api/mcp/config/servers/{serverName}"
  },
  "mcp.servers.reveal": {
    "method": "GET",
    "path": "/api/mcp/servers/reveal"
  },
  "mcp.servers.role.set": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/role"
  },
  "mcp.servers.tools.block": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/block"
  },
  "mcp.servers.tools.exempt": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/exempt"
  },
  "mcp.servers.tools.repin": {
    "method": "POST",
    "path": "/api/mcp/servers/{serverName}/repin-tools"
  },
  "mcp.servers.tools.unblock": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/unblock"
  },
  "mcp.servers.tools.unexempt": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/tools/{toolName}/unexempt"
  },
  "mcp.servers.trust.set": {
    "method": "POST",
    "path": "/api/mcp/config/servers/{serverName}/trust"
  },
  "mcp.servers.upsert": {
    "method": "POST",
    "path": "/api/mcp/config/servers"
  },
  "mcp.tools.drifted.list": {
    "method": "GET",
    "path": "/api/mcp/drifted-tools"
  },
  "mcp.tools.list": {
    "method": "GET",
    "path": "/api/mcp/tools"
  },
  "media.analyze": {
    "method": "POST",
    "path": "/api/media/analyze"
  },
  "media.collect": {
    "method": "POST",
    "path": "/api/media/collect"
  },
  "media.generate": {
    "method": "POST",
    "path": "/api/media/generate"
  },
  "media.providers.list": {
    "method": "GET",
    "path": "/api/media/providers"
  },
  "media.transform": {
    "method": "POST",
    "path": "/api/media/transform"
  },
  "multimodal.analyze": {
    "method": "POST",
    "path": "/api/multimodal/analyze"
  },
  "multimodal.packet": {
    "method": "POST",
    "path": "/api/multimodal/packet"
  },
  "multimodal.providers.list": {
    "method": "GET",
    "path": "/api/multimodal/providers"
  },
  "multimodal.status": {
    "method": "GET",
    "path": "/api/multimodal"
  },
  "multimodal.writeback": {
    "method": "POST",
    "path": "/api/multimodal/writeback"
  },
  "memory.consolidation.receipts": {
    "method": "GET",
    "path": "/api/memory/consolidation/receipts"
  },
  "memory.doctor": {
    "method": "GET",
    "path": "/api/memory/doctor"
  },
  "memory.embeddings.default.set": {
    "method": "POST",
    "path": "/api/memory/embeddings/default"
  },
  "memory.projections.get": {
    "method": "GET",
    "path": "/api/memory/projections/{id}"
  },
  "memory.projections.list": {
    "method": "GET",
    "path": "/api/memory/projections"
  },
  "memory.records.add": {
    "method": "POST",
    "path": "/api/memory/records"
  },
  "memory.records.delete": {
    "method": "DELETE",
    "path": "/api/memory/records/{id}"
  },
  "memory.records.export": {
    "method": "POST",
    "path": "/api/memory/records/export"
  },
  "memory.records.get": {
    "method": "GET",
    "path": "/api/memory/records/{id}"
  },
  "memory.records.import": {
    "method": "POST",
    "path": "/api/memory/records/import"
  },
  "memory.records.links.add": {
    "method": "POST",
    "path": "/api/memory/records/{id}/links"
  },
  "memory.records.links.list": {
    "method": "GET",
    "path": "/api/memory/records/{id}/links"
  },
  "memory.records.list": {
    "method": "POST",
    "path": "/api/memory/records/list"
  },
  "memory.records.search": {
    "method": "POST",
    "path": "/api/memory/records/search"
  },
  "memory.records.search-semantic": {
    "method": "POST",
    "path": "/api/memory/records/search-semantic"
  },
  "memory.records.update": {
    "method": "POST",
    "path": "/api/memory/records/{id}/update"
  },
  "memory.records.update-review": {
    "method": "POST",
    "path": "/api/memory/records/{id}/review"
  },
  "memory.review-queue": {
    "method": "GET",
    "path": "/api/memory/review-queue"
  },
  "memory.snapshots.list": {
    "method": "GET",
    "path": "/api/memory/snapshots"
  },
  "memory.snapshots.restore": {
    "method": "POST",
    "path": "/api/memory/snapshots/restore"
  },
  "memory.vector.rebuild": {
    "method": "POST",
    "path": "/api/memory/vector/rebuild"
  },
  "memory.vector.stats": {
    "method": "GET",
    "path": "/api/memory/vector"
  },
  "occasions.acknowledge": {
    "method": "POST",
    "path": "/api/occasions/acknowledge"
  },
  "occasions.answer": {
    "method": "POST",
    "path": "/api/occasions/answer"
  },
  "occasions.confirm": {
    "method": "POST",
    "path": "/api/occasions/confirm"
  },
  "occasions.conflict.resolve": {
    "method": "POST",
    "path": "/api/occasions/conflict/resolve"
  },
  "occasions.gifts": {
    "method": "POST",
    "path": "/api/occasions/gifts"
  },
  "occasions.interview.answer": {
    "method": "POST",
    "path": "/api/occasions/interview/answer"
  },
  "occasions.interview.get": {
    "method": "POST",
    "path": "/api/occasions/interview"
  },
  "occasions.interview.record": {
    "method": "POST",
    "path": "/api/occasions/interview/record"
  },
  "occasions.list": {
    "method": "GET",
    "path": "/api/occasions"
  },
  "occasions.pending": {
    "method": "GET",
    "path": "/api/occasions/pending"
  },
  "occasions.plans.confirm": {
    "method": "POST",
    "path": "/api/occasions/plans/confirm"
  },
  "occasions.plans.list": {
    "method": "GET",
    "path": "/api/occasions/plans"
  },
  "occasions.plans.propose": {
    "method": "POST",
    "path": "/api/occasions/plans/propose"
  },
  "occasions.plans.remove": {
    "method": "POST",
    "path": "/api/occasions/plans/remove"
  },
  "occasions.plans.update": {
    "method": "POST",
    "path": "/api/occasions/plans/update"
  },
  "occasions.propose": {
    "method": "POST",
    "path": "/api/occasions/propose"
  },
  "occasions.remove": {
    "method": "POST",
    "path": "/api/occasions/remove"
  },
  "occasions.state": {
    "method": "GET",
    "path": "/api/occasions/state"
  },
  "occasions.sweep": {
    "method": "POST",
    "path": "/api/occasions/sweep"
  },
  "occasions.update": {
    "method": "POST",
    "path": "/api/occasions/update"
  },
  "panels.list": {
    "method": "GET",
    "path": "/api/panels"
  },
  "panels.open": {
    "method": "POST",
    "path": "/api/panels/open"
  },
  "payments.budget.status": {
    "method": "GET",
    "path": "/api/payments/budget"
  },
  "payments.cards.create": {
    "method": "POST",
    "path": "/api/payments/cards"
  },
  "payments.cards.delete": {
    "method": "DELETE",
    "path": "/api/payments/cards/{id}"
  },
  "payments.cards.list": {
    "method": "GET",
    "path": "/api/payments/cards"
  },
  "payments.checkout.approve": {
    "method": "POST",
    "path": "/api/payments/checkout/approve"
  },
  "payments.checkout.begin": {
    "method": "POST",
    "path": "/api/payments/checkout/begin"
  },
  "payments.purchase.approve": {
    "method": "POST",
    "path": "/api/payments/purchase/approve"
  },
  "payments.purchase.cancel": {
    "method": "POST",
    "path": "/api/payments/purchase/cancel"
  },
  "payments.purchase.deny": {
    "method": "POST",
    "path": "/api/payments/purchase/deny"
  },
  "payments.purchase.reconcile": {
    "method": "POST",
    "path": "/api/payments/purchase/reconcile"
  },
  "payments.purchase.securityCode": {
    "method": "POST",
    "path": "/api/payments/purchase/security-code"
  },
  "payments.purchase.status": {
    "method": "GET",
    "path": "/api/payments/purchase/status"
  },
  "payments.purchases.list": {
    "method": "GET",
    "path": "/api/payments/purchases"
  },
  "payments.standing.create": {
    "method": "POST",
    "path": "/api/payments/standing"
  },
  "payments.standing.delete": {
    "method": "POST",
    "path": "/api/payments/standing/delete"
  },
  "payments.standing.list": {
    "method": "GET",
    "path": "/api/payments/standing"
  },
  "principals.create": {
    "method": "POST",
    "path": "/api/principals"
  },
  "principals.delete": {
    "method": "DELETE",
    "path": "/api/principals/{principalId}"
  },
  "principals.get": {
    "method": "GET",
    "path": "/api/principals/{principalId}"
  },
  "principals.list": {
    "method": "GET",
    "path": "/api/principals"
  },
  "principals.resolve": {
    "method": "POST",
    "path": "/api/principals/resolve"
  },
  "principals.update": {
    "method": "POST",
    "path": "/api/principals/{principalId}/update"
  },
  "profile.append": {
    "method": "POST",
    "path": "/api/profile/append"
  },
  "profile.forget": {
    "method": "POST",
    "path": "/api/profile/forget"
  },
  "profile.get": {
    "method": "GET",
    "path": "/api/profile/fields/{fieldId}"
  },
  "profile.person": {
    "method": "POST",
    "path": "/api/profile/person"
  },
  "profile.provenance": {
    "method": "GET",
    "path": "/api/profile/fields/{fieldId}/provenance"
  },
  "profile.read": {
    "method": "GET",
    "path": "/api/profile"
  },
  "profile.set": {
    "method": "POST",
    "path": "/api/profile/set"
  },
  "profile.status": {
    "method": "GET",
    "path": "/api/profile/status"
  },
  "profile.undo": {
    "method": "POST",
    "path": "/api/profile/undo"
  },
  "models.current.get": {
    "method": "GET",
    "path": "/api/models/current"
  },
  "models.current.set": {
    "method": "PATCH",
    "path": "/api/models/current"
  },
  "models.list": {
    "method": "GET",
    "path": "/api/models"
  },
  "models.refresh": {
    "method": "POST",
    "path": "/api/models/refresh"
  },
  "providers.get": {
    "method": "GET",
    "path": "/api/providers/{providerId}"
  },
  "providers.list": {
    "method": "GET",
    "path": "/api/providers"
  },
  "providers.usage.get": {
    "method": "GET",
    "path": "/api/providers/{providerId}/usage"
  },
  "stepup.challenge.mint": {
    "method": "POST",
    "path": "/api/stepup/challenge"
  },
  "stepup.credentials.list": {
    "method": "GET",
    "path": "/api/stepup/credentials"
  },
  "stepup.credentials.register": {
    "method": "POST",
    "path": "/api/stepup/credentials"
  },
  "stepup.credentials.remove": {
    "method": "DELETE",
    "path": "/api/stepup/credentials/{credentialId}"
  },
  "remote.backends.list": {
    "method": "GET",
    "path": "/api/remote/backends"
  },
  "remote.backends.register": {
    "method": "POST",
    "path": "/api/remote/backends"
  },
  "remote.backends.remove": {
    "method": "DELETE",
    "path": "/api/remote/backends/{peerId}"
  },
  "remote.node_host.contract": {
    "method": "GET",
    "path": "/api/remote/node-host/contract"
  },
  "remote.pair.requests.approve": {
    "method": "POST",
    "path": "/api/remote/pair/requests/{requestId}/approve"
  },
  "remote.pair.requests.list": {
    "method": "GET",
    "path": "/api/remote/pair/requests"
  },
  "remote.pair.requests.reject": {
    "method": "POST",
    "path": "/api/remote/pair/requests/{requestId}/reject"
  },
  "remote.peers.disconnect": {
    "method": "POST",
    "path": "/api/remote/peers/{peerId}/disconnect"
  },
  "remote.peers.get": {
    "method": "GET",
    "path": "/api/remote/peers/{peerId}"
  },
  "remote.peers.invoke": {
    "method": "POST",
    "path": "/api/remote/peers/{peerId}/invoke"
  },
  "remote.peers.list": {
    "method": "GET",
    "path": "/api/remote/peers"
  },
  "remote.peers.token.revoke": {
    "method": "POST",
    "path": "/api/remote/peers/{peerId}/token/revoke"
  },
  "remote.peers.token.rotate": {
    "method": "POST",
    "path": "/api/remote/peers/{peerId}/token/rotate"
  },
  "remote.snapshot": {
    "method": "GET",
    "path": "/api/remote"
  },
  "remote.work.cancel": {
    "method": "POST",
    "path": "/api/remote/work/{workId}/cancel"
  },
  "remote.work.list": {
    "method": "GET",
    "path": "/api/remote/work"
  },
  "review.snapshot": {
    "method": "GET",
    "path": "/api/review"
  },
  "routes.bindings.create": {
    "method": "POST",
    "path": "/api/routes/bindings"
  },
  "routes.bindings.delete": {
    "method": "DELETE",
    "path": "/api/routes/bindings/{bindingId}"
  },
  "routes.bindings.list": {
    "method": "GET",
    "path": "/api/routes/bindings"
  },
  "routes.bindings.update": {
    "method": "PATCH",
    "path": "/api/routes/bindings/{bindingId}"
  },
  "routes.snapshot": {
    "method": "GET",
    "path": "/api/routes"
  },
  "surfaces.list": {
    "method": "GET",
    "path": "/api/surfaces"
  },
  "devices.artifacts.delete": {
    "method": "DELETE",
    "path": "/api/devices/artifacts/{artifactId}"
  },
  "devices.artifacts.list": {
    "method": "GET",
    "path": "/api/devices/artifacts"
  },
  "devices.artifacts.read": {
    "method": "GET",
    "path": "/api/devices/artifacts/{artifactId}"
  },
  "devices.capability.request": {
    "method": "POST",
    "path": "/api/devices/capability/request"
  },
  "devices.grants.list": {
    "method": "GET",
    "path": "/api/devices/grants"
  },
  "devices.grants.revoke": {
    "method": "POST",
    "path": "/api/devices/grants/revoke"
  },
  "devices.housekeeping.run": {
    "method": "POST",
    "path": "/api/devices/housekeeping"
  },
  "devices.nodes.list": {
    "method": "GET",
    "path": "/api/devices/nodes"
  },
  "runtime.metrics.get": {
    "method": "GET",
    "path": "/api/runtime/metrics"
  },
  "scheduler.capacity": {
    "method": "GET",
    "path": "/api/runtime/scheduler"
  },
  "services.install": {
    "method": "POST",
    "path": "/api/service/install"
  },
  "services.restart": {
    "method": "POST",
    "path": "/api/service/restart"
  },
  "services.start": {
    "method": "POST",
    "path": "/api/service/start"
  },
  "services.status": {
    "method": "GET",
    "path": "/api/service/status"
  },
  "services.stop": {
    "method": "POST",
    "path": "/api/service/stop"
  },
  "services.uninstall": {
    "method": "POST",
    "path": "/api/service/uninstall"
  },
  "sessions.close": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/close"
  },
  "sessions.contextUsage.get": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}/context-usage"
  },
  "sessions.create": {
    "method": "POST",
    "path": "/api/sessions"
  },
  "sessions.delete": {
    "method": "DELETE",
    "path": "/api/sessions/{sessionId}"
  },
  "sessions.detach": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/detach"
  },
  "sessions.followUp": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/follow-up"
  },
  "sessions.get": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}"
  },
  "sessions.inputs.cancel": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/inputs/{inputId}/cancel"
  },
  "sessions.inputs.deliver": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/inputs/{inputId}/deliver"
  },
  "sessions.inputs.list": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}/inputs"
  },
  "sessions.integration.snapshot": {
    "method": "GET",
    "path": "/api/session"
  },
  "sessions.list": {
    "method": "GET",
    "path": "/api/sessions"
  },
  "sessions.messages.create": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/messages"
  },
  "sessions.messages.list": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}/messages"
  },
  "sessions.permissionMode.get": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}/permission-mode"
  },
  "sessions.permissionMode.set": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/permission-mode"
  },
  "sessions.queuedMessages.delete": {
    "method": "DELETE",
    "path": "/api/sessions/{sessionId}/queued-messages/{messageId}"
  },
  "sessions.queuedMessages.edit": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/queued-messages/{messageId}"
  },
  "sessions.queuedMessages.list": {
    "method": "GET",
    "path": "/api/sessions/{sessionId}/queued-messages"
  },
  "sessions.register": {
    "method": "POST",
    "path": "/api/sessions/register"
  },
  "sessions.reopen": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/reopen"
  },
  "sessions.steer": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/steer"
  },
  "sessions.toolCalls.cancel": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/tool-calls/{callId}/cancel"
  },
  "sessions.turns.cancel": {
    "method": "POST",
    "path": "/api/sessions/{sessionId}/turns/cancel"
  },
  "security.settings": {
    "method": "GET",
    "path": "/api/security-settings"
  },
  "settings.snapshot": {
    "method": "GET",
    "path": "/api/settings"
  },
  "skills.create": {
    "method": "POST",
    "path": "/api/skills"
  },
  "skills.delete": {
    "method": "DELETE",
    "path": "/api/skills/{name}"
  },
  "skills.get": {
    "method": "GET",
    "path": "/api/skills/{name}"
  },
  "skills.list": {
    "method": "GET",
    "path": "/api/skills"
  },
  "skills.update": {
    "method": "POST",
    "path": "/api/skills/{name}/update"
  },
  "tasks.cancel": {
    "method": "POST",
    "path": "/api/tasks/{taskId}/cancel"
  },
  "tasks.create": {
    "method": "POST",
    "path": "/task"
  },
  "tasks.get": {
    "method": "GET",
    "path": "/api/tasks/{taskId}"
  },
  "tasks.list": {
    "method": "GET",
    "path": "/api/tasks"
  },
  "tasks.retry": {
    "method": "POST",
    "path": "/api/tasks/{taskId}/retry"
  },
  "tasks.status": {
    "method": "GET",
    "path": "/task/{agentId}"
  },
  "telemetry.errors.list": {
    "method": "GET",
    "path": "/api/v1/telemetry/errors"
  },
  "telemetry.events.list": {
    "method": "GET",
    "path": "/api/v1/telemetry/events"
  },
  "telemetry.metrics.get": {
    "method": "GET",
    "path": "/api/v1/telemetry/metrics"
  },
  "telemetry.otlp.logs": {
    "method": "GET",
    "path": "/api/v1/telemetry/otlp/v1/logs"
  },
  "telemetry.otlp.metrics": {
    "method": "GET",
    "path": "/api/v1/telemetry/otlp/v1/metrics"
  },
  "telemetry.otlp.traces": {
    "method": "GET",
    "path": "/api/v1/telemetry/otlp/v1/traces"
  },
  "telemetry.snapshot": {
    "method": "GET",
    "path": "/api/v1/telemetry"
  },
  "telemetry.stream": {
    "method": "GET",
    "path": "/api/v1/telemetry/stream"
  },
  "telemetry.traces.list": {
    "method": "GET",
    "path": "/api/v1/telemetry/traces"
  },
  "voice.providers.list": {
    "method": "GET",
    "path": "/api/voice/providers"
  },
  "voice.realtime.session": {
    "method": "POST",
    "path": "/api/voice/realtime/session"
  },
  "voice.status": {
    "method": "GET",
    "path": "/api/voice"
  },
  "voice.stt": {
    "method": "POST",
    "path": "/api/voice/stt"
  },
  "voice.tts": {
    "method": "POST",
    "path": "/api/voice/tts"
  },
  "voice.tts.stream": {
    "method": "POST",
    "path": "/api/voice/tts/stream"
  },
  "voice.voices.list": {
    "method": "GET",
    "path": "/api/voice/voices"
  },
  "watchers.create": {
    "method": "POST",
    "path": "/api/watchers"
  },
  "watchers.delete": {
    "method": "DELETE",
    "path": "/api/watchers/{watcherId}"
  },
  "watchers.list": {
    "method": "GET",
    "path": "/api/watchers"
  },
  "watchers.run": {
    "method": "POST",
    "path": "/api/watchers/{watcherId}/run"
  },
  "watchers.start": {
    "method": "POST",
    "path": "/api/watchers/{watcherId}/start"
  },
  "watchers.stop": {
    "method": "POST",
    "path": "/api/watchers/{watcherId}/stop"
  },
  "watchers.update": {
    "method": "PATCH",
    "path": "/api/watchers/{watcherId}"
  },
  "web_search.providers.list": {
    "method": "GET",
    "path": "/api/web-search/providers"
  },
  "web_search.query": {
    "method": "POST",
    "path": "/api/web-search/query"
  },
  "work.branch.discard": {
    "method": "POST",
    "path": "/api/work/branch/discard"
  },
  "work.branch.merge": {
    "method": "POST",
    "path": "/api/work/branch/merge"
  },
  "work.list": {
    "method": "GET",
    "path": "/api/work"
  },
  "work.plan.approve": {
    "method": "POST",
    "path": "/api/work/plan/approve"
  },
  "work.plan.discard": {
    "method": "POST",
    "path": "/api/work/plan/discard"
  },
  "work.plan.redo": {
    "method": "POST",
    "path": "/api/work/plan/redo"
  },
  "work.plan.step.drop": {
    "method": "POST",
    "path": "/api/work/plan/step/drop"
  },
  "work.plan.step.edit": {
    "method": "POST",
    "path": "/api/work/plan/step/edit"
  },
  "work.plan.step.move": {
    "method": "POST",
    "path": "/api/work/plan/step/move"
  },
  "work.target": {
    "method": "POST",
    "path": "/api/work/target"
  },
  "workLedger.execution.cancel": {
    "method": "POST",
    "path": "/api/work-ledger/execution/cancel"
  },
  "workLedger.execution.resume": {
    "method": "POST",
    "path": "/api/work-ledger/execution/resume"
  },
  "workLedger.execution.start": {
    "method": "POST",
    "path": "/api/work-ledger/execution/start"
  },
  "workLedger.execution.status": {
    "method": "POST",
    "path": "/api/work-ledger/execution/status"
  },
  "workLedger.history": {
    "method": "GET",
    "path": "/api/work-ledger/history"
  },
  "workLedger.intake.admit": {
    "method": "POST",
    "path": "/api/work-ledger/intake/admit"
  },
  "workLedger.intake.cancel": {
    "method": "POST",
    "path": "/api/work-ledger/intake/cancel"
  },
  "workLedger.intake.capture": {
    "method": "POST",
    "path": "/api/work-ledger/intake/capture"
  },
  "workLedger.intake.get": {
    "method": "POST",
    "path": "/api/work-ledger/intake/get"
  },
  "workLedger.intake.resume": {
    "method": "POST",
    "path": "/api/work-ledger/intake/resume"
  },
  "workLedger.project": {
    "method": "GET",
    "path": "/api/work-ledger/project"
  },
  "workLedger.snapshot": {
    "method": "GET",
    "path": "/api/work-ledger/snapshot"
  },
  "workLedger.submission.get": {
    "method": "POST",
    "path": "/api/work-ledger/submissions/get"
  },
  "workLedger.submit": {
    "method": "POST",
    "path": "/api/work-ledger/submissions"
  },
  "workLedger.turn.cancel": {
    "method": "POST",
    "path": "/api/work-ledger/turn/cancel"
  },
  "workLedger.turn.session": {
    "method": "POST",
    "path": "/api/work-ledger/turn/session"
  },
  "workLedger.turn.start": {
    "method": "POST",
    "path": "/api/work-ledger/turn/start"
  },
  "workLedger.turn.startAgent": {
    "method": "POST",
    "path": "/api/work-ledger/turn/startAgent"
  },
  "workLedger.turn.status": {
    "method": "POST",
    "path": "/api/work-ledger/turn/status"
  },
  "workspaces.registrations.add": {
    "method": "POST",
    "path": "/api/workspaces/registrations"
  },
  "workspaces.registrations.list": {
    "method": "GET",
    "path": "/api/workspaces/registrations"
  },
  "workspaces.registrations.remove": {
    "method": "DELETE",
    "path": "/api/workspaces/registrations"
  },
  "workspaces.resolve": {
    "method": "POST",
    "path": "/api/workspaces/resolve"
  },
  "worktrees.snapshot": {
    "method": "GET",
    "path": "/api/worktrees"
  }
} as const;

/**
 * Methods reachable ONLY through the generic gateway-method invoke endpoint
 * (transport ['ws'], no http binding). The webui posts these to
 * /api/control-plane/methods/{methodId}/invoke.
 */
export const WEBUI_WS_INVOKE_METHOD_IDS: readonly string[] = [
  "acp.agents.list",
  "acp.sessions.create",
  "harnesses.list",
  "harnesses.select",
  "approvals.raise",
  "inbox.answer",
  "inbox.delivery",
  "inbox.list",
  "inbox.post",
  "inbox.withdraw",
  "automation.schedules.preview",
  "capabilities.find",
  "capabilities.list",
  "capabilities.run",
  "places.counts",
  "channels.test.send",
  "checkpoints.create",
  "checkpoints.diff",
  "checkpoints.list",
  "checkpoints.restore",
  "checkpoints.restorePreview",
  "checkpoints.revertHunk",
  "checkpoints.revertHunkPreview",
  "credentials.delete",
  "credentials.set",
  "contracts.budget",
  "contracts.dispatch",
  "contracts.remove",
  "contracts.retryUnit",
  "contracts.status",
  "contracts.summaries",
  "relay.codes.list",
  "relay.codes.revoke",
  "relay.pairing.mint",
  "relay.reachability.get",
  "update.check",
  "update.status",
  "cost.attribution.get",
  "notifications.deadLetters.list",
  "notifications.deadLetters.replay",
  "notifications.send",
  "email.attachment.get",
  "email.draft.update",
  "email.drafts.list",
  "email.expectation.cancel",
  "email.expectation.list",
  "email.expectation.open",
  "email.expectation.wait",
  "email.inbound.status",
  "email.inbox.update",
  "flags.graduation.report",
  "flags.status",
  "fleet.archive",
  "fleet.archived.list",
  "fleet.archiveFinished",
  "fleet.attempts.judge",
  "fleet.attempts.list",
  "fleet.attempts.pick",
  "fleet.clean",
  "fleet.conflicts.list",
  "fleet.conflicts.resolve",
  "fleet.conflicts.retry",
  "fleet.interrupt",
  "fleet.list",
  "fleet.observed.steer",
  "fleet.resume",
  "fleet.snapshot",
  "fleet.steer",
  "fleet.stop",
  "fleet.unarchive",
  "ops.doctor",
  "hooks.trace.post",
  "memory.consolidation.decide",
  "pairing.handoff.complete",
  "pairing.handoff.create",
  "pairing.outsideAgent.issue",
  "pairing.posture.get",
  "pairing.serve.network",
  "pairing.tokens.create",
  "pairing.tokens.delete",
  "pairing.tokens.list",
  "pairing.tokens.migrate",
  "pairing.tokens.rename",
  "pairing.tokens.revokeShared",
  "permissions.audit.post",
  "permissions.rules.delete",
  "permissions.rules.list",
  "context.windows.learned.post",
  "harnesses.auth.cancel",
  "harnesses.auth.logout",
  "harnesses.auth.start",
  "harnesses.auth.status",
  "harnesses.auth.submitCode",
  "harnesses.models",
  "harnesses.usage",
  "providers.apiKey.set",
  "providers.subscription.signIn.begin",
  "providers.subscription.signIn.finish",
  "push.subscriptions.create",
  "push.subscriptions.delete",
  "push.subscriptions.list",
  "push.subscriptions.reconcile",
  "push.subscriptions.verify",
  "push.vapid.get",
  "quota.fanout.get",
  "quota.snapshot.get",
  "secureAddress.get",
  "secureAddress.reissue",
  "secureAddress.replaceAuthority",
  "secureAddress.serve",
  "secureAddress.set",
  "tailscale.get",
  "tailscale.serve.run",
  "tailscale.serve.stop",
  "rewind.apply",
  "rewind.conversation.host.register",
  "rewind.conversation.host.release",
  "rewind.conversation.hosts.list",
  "rewind.conversation.requests.answer",
  "rewind.conversation.requests.take",
  "rewind.plan",
  "rewind.undo",
  "sessions.changes.get",
  "sessions.checkpoints.changed",
  "sessions.hosted.attach",
  "sessions.hosted.create",
  "sessions.hosted.detach",
  "sessions.hosted.history",
  "sessions.hosted.kill",
  "sessions.hosted.list",
  "sessions.hosted.share",
  "sessions.hosted.unshare",
  "sessions.hosted.workspaces",
  "sessions.search",
  "watchers.triggers.cancel",
  "watchers.triggers.create",
  "watchers.triggers.grant.list",
  "watchers.triggers.grant.register",
  "watchers.triggers.history",
  "watchers.triggers.list",
  "watchers.triggers.preview",
  "watchers.triggers.reset",
  "watchers.triggers.status",
  "workspaces.projects.list",
  "worktrees.discard",
  "worktrees.setup.run"
] as const;

/** methodId -> disposition for every cataloged method. */
export const WEBUI_METHOD_DISPOSITION: Readonly<Record<string, WebuiMethodDisposition>> = {
  "accounts.snapshot": "rest",
  "acp.agents.list": "ws-invoke",
  "acp.sessions.create": "ws-invoke",
  "harnesses.list": "ws-invoke",
  "harnesses.select": "ws-invoke",
  "approvals.approve": "rest",
  "approvals.cancel": "rest",
  "approvals.claim": "rest",
  "approvals.deny": "rest",
  "approvals.list": "rest",
  "approvals.raise": "ws-invoke",
  "inbox.answer": "ws-invoke",
  "inbox.delivery": "ws-invoke",
  "inbox.list": "ws-invoke",
  "inbox.post": "ws-invoke",
  "inbox.withdraw": "ws-invoke",
  "artifacts.content.get": "rest",
  "artifacts.create": "rest",
  "artifacts.get": "rest",
  "artifacts.list": "rest",
  "local_auth.bootstrap.delete": "rest",
  "local_auth.sessions.delete": "rest",
  "local_auth.status": "rest",
  "local_auth.users.create": "rest",
  "local_auth.users.delete": "rest",
  "local_auth.users.password.rotate": "rest",
  "local_auth.users.scopes.set": "rest",
  "authority.status": "rest",
  "automation.heartbeat.list": "rest",
  "automation.heartbeat.run": "rest",
  "automation.integration.snapshot": "rest",
  "automation.jobs.create": "rest",
  "automation.jobs.delete": "rest",
  "automation.jobs.disable": "rest",
  "automation.jobs.enable": "rest",
  "automation.jobs.list": "rest",
  "automation.jobs.run": "rest",
  "automation.jobs.update": "rest",
  "automation.runs.cancel": "rest",
  "automation.runs.get": "rest",
  "automation.runs.list": "rest",
  "automation.runs.retry": "rest",
  "automation.schedules.create": "rest",
  "automation.schedules.delete": "rest",
  "automation.schedules.list": "rest",
  "automation.schedules.pause": "rest",
  "automation.schedules.preview": "ws-invoke",
  "automation.schedules.resume": "rest",
  "automation.schedules.run": "rest",
  "batch.jobs.cancel": "rest",
  "batch.jobs.create": "rest",
  "batch.jobs.get": "rest",
  "batch.jobs.list": "rest",
  "batch.providerBatches.cancel": "rest",
  "batch.run": "rest",
  "batch.runtime.get": "rest",
  "browser.click": "rest",
  "browser.extract": "rest",
  "browser.history.back": "rest",
  "browser.history.forward": "rest",
  "browser.navigate": "rest",
  "browser.press": "rest",
  "browser.provision": "rest",
  "browser.readText": "rest",
  "browser.screenshot": "rest",
  "browser.scroll": "rest",
  "browser.select": "rest",
  "browser.sessions.attach": "rest",
  "browser.sessions.close": "rest",
  "browser.sessions.launch": "rest",
  "browser.sessions.list": "rest",
  "browser.sessions.release": "rest",
  "browser.snapshot": "rest",
  "browser.status": "rest",
  "browser.tabs.close": "rest",
  "browser.tabs.create": "rest",
  "browser.tabs.list": "rest",
  "browser.tabs.switch": "rest",
  "browser.type": "rest",
  "browser.waitFor": "rest",
  "calendar.calendars.list": "rest",
  "calendar.events.create": "rest",
  "calendar.events.delete": "rest",
  "calendar.events.get": "rest",
  "calendar.events.list": "rest",
  "calendar.events.update": "rest",
  "calendar.ics.export": "rest",
  "calendar.ics.import": "rest",
  "capabilities.find": "ws-invoke",
  "capabilities.list": "ws-invoke",
  "capabilities.run": "ws-invoke",
  "places.counts": "ws-invoke",
  "channels.accounts.action.default": "rest",
  "channels.accounts.action.named": "rest",
  "channels.accounts.get": "rest",
  "channels.accounts.list": "rest",
  "channels.accounts.surface.list": "rest",
  "channels.actions.invoke": "rest",
  "channels.actions.list": "rest",
  "channels.actions.surface.list": "rest",
  "channels.agent_tools.list": "rest",
  "channels.agent_tools.surface.list": "rest",
  "channels.allowlist.edit": "rest",
  "channels.allowlist.resolve": "rest",
  "channels.authorize": "rest",
  "channels.capabilities.list": "rest",
  "channels.capabilities.surface.list": "rest",
  "channels.directory.query": "rest",
  "channels.doctor.get": "rest",
  "channels.drafts.delete": "rest",
  "channels.drafts.get": "rest",
  "channels.drafts.list": "rest",
  "channels.drafts.save": "rest",
  "channels.inbox.applyLabels": "rest",
  "channels.inbox.list": "rest",
  "channels.inbox.triage": "rest",
  "channels.lifecycle.get": "rest",
  "channels.policies.audit": "rest",
  "channels.policies.list": "rest",
  "channels.policies.update": "rest",
  "channels.profiles.delete": "rest",
  "channels.profiles.get": "rest",
  "channels.profiles.list": "rest",
  "channels.profiles.set": "rest",
  "channels.repairs.list": "rest",
  "channels.routing.assign": "rest",
  "channels.routing.delete": "rest",
  "channels.routing.list": "rest",
  "channels.setup.get": "rest",
  "channels.status": "rest",
  "channels.targets.resolve": "rest",
  "channels.test.send": "ws-invoke",
  "channels.tools.invoke": "rest",
  "channels.tools.list": "rest",
  "channels.tools.surface.list": "rest",
  "homeassistant.conversation.cancel": "rest",
  "homeassistant.conversation.health": "rest",
  "homeassistant.conversation.stream": "rest",
  "homeassistant.conversation.submit": "rest",
  "checkin.config.get": "rest",
  "checkin.config.set": "rest",
  "checkin.receipts.list": "rest",
  "checkin.run": "rest",
  "checkpoints.create": "ws-invoke",
  "checkpoints.diff": "ws-invoke",
  "checkpoints.list": "ws-invoke",
  "checkpoints.restore": "ws-invoke",
  "checkpoints.restorePreview": "ws-invoke",
  "checkpoints.revertHunk": "ws-invoke",
  "checkpoints.revertHunkPreview": "ws-invoke",
  "ci.status": "rest",
  "ci.watches.create": "rest",
  "ci.watches.delete": "rest",
  "ci.watches.list": "rest",
  "ci.watches.run": "rest",
  "cloudflare.credentials.verify": "rest",
  "cloudflare.disable": "rest",
  "cloudflare.provision": "rest",
  "cloudflare.resources.list": "rest",
  "cloudflare.status": "rest",
  "cloudflare.token.create": "rest",
  "cloudflare.token.requirements.get": "rest",
  "cloudflare.worker.verify": "rest",
  "companion.chat.attachments.remove": "rest",
  "companion.chat.branches.switch": "rest",
  "companion.chat.events.stream": "rest",
  "companion.chat.messages.create": "rest",
  "companion.chat.messages.edit": "rest",
  "companion.chat.messages.list": "rest",
  "companion.chat.messages.retry": "rest",
  "companion.chat.messages.search": "rest",
  "companion.chat.messages.steer": "rest",
  "companion.chat.queuedMessages.delete": "rest",
  "companion.chat.queuedMessages.edit": "rest",
  "companion.chat.queuedMessages.list": "rest",
  "companion.chat.sessions.close": "rest",
  "companion.chat.sessions.create": "rest",
  "companion.chat.sessions.delete": "rest",
  "companion.chat.sessions.get": "rest",
  "companion.chat.sessions.list": "rest",
  "companion.chat.sessions.reopen": "rest",
  "companion.chat.sessions.update": "rest",
  "companion.chat.turns.cancel": "rest",
  "config.get": "rest",
  "config.reset": "rest",
  "config.set": "rest",
  "config.setMany": "rest",
  "credentials.delete": "ws-invoke",
  "credentials.get": "rest",
  "credentials.set": "ws-invoke",
  "continuity.snapshot": "rest",
  "contracts.budget": "ws-invoke",
  "contracts.cancel": "rest",
  "contracts.dispatch": "ws-invoke",
  "contracts.get": "rest",
  "contracts.list": "rest",
  "contracts.remove": "ws-invoke",
  "contracts.reply": "rest",
  "contracts.retryUnit": "ws-invoke",
  "contracts.start": "rest",
  "contracts.status": "ws-invoke",
  "contracts.summaries": "ws-invoke",
  "control.auth.current": "rest",
  "control.auth.login": "rest",
  "control.auth.logout": "rest",
  "control.clients.list": "rest",
  "control.contract": "rest",
  "control.events.catalog": "rest",
  "control.events.stream": "rest",
  "control.messages.list": "rest",
  "control.methods.get": "rest",
  "control.methods.list": "rest",
  "control.snapshot": "rest",
  "control.status": "rest",
  "control.web": "rest",
  "relay.codes.list": "ws-invoke",
  "relay.codes.revoke": "ws-invoke",
  "relay.pairing.mint": "ws-invoke",
  "relay.reachability.get": "ws-invoke",
  "update.check": "ws-invoke",
  "update.status": "ws-invoke",
  "cost.attribution.get": "ws-invoke",
  "deliveries.get": "rest",
  "deliveries.list": "rest",
  "notifications.deadLetters.list": "ws-invoke",
  "notifications.deadLetters.replay": "ws-invoke",
  "notifications.send": "ws-invoke",
  "email.attachment.get": "ws-invoke",
  "email.draft.create": "rest",
  "email.draft.update": "ws-invoke",
  "email.drafts.list": "ws-invoke",
  "email.expectation.cancel": "ws-invoke",
  "email.expectation.list": "ws-invoke",
  "email.expectation.open": "ws-invoke",
  "email.expectation.wait": "ws-invoke",
  "email.inbound.status": "ws-invoke",
  "email.inbox.list": "rest",
  "email.inbox.read": "rest",
  "email.inbox.update": "ws-invoke",
  "email.send": "rest",
  "flags.graduation.report": "ws-invoke",
  "flags.status": "ws-invoke",
  "fleet.archive": "ws-invoke",
  "fleet.archived.list": "ws-invoke",
  "fleet.archiveFinished": "ws-invoke",
  "fleet.attempts.judge": "ws-invoke",
  "fleet.attempts.list": "ws-invoke",
  "fleet.attempts.pick": "ws-invoke",
  "fleet.clean": "ws-invoke",
  "fleet.conflicts.list": "ws-invoke",
  "fleet.conflicts.resolve": "ws-invoke",
  "fleet.conflicts.retry": "ws-invoke",
  "fleet.graph.get": "rest",
  "fleet.interrupt": "ws-invoke",
  "fleet.list": "ws-invoke",
  "fleet.observed.steer": "ws-invoke",
  "fleet.resume": "ws-invoke",
  "fleet.snapshot": "ws-invoke",
  "fleet.steer": "ws-invoke",
  "fleet.stop": "ws-invoke",
  "fleet.unarchive": "ws-invoke",
  "health.snapshot": "rest",
  "ops.doctor": "ws-invoke",
  "ops.memory.get": "rest",
  "power.keepAwake.set": "rest",
  "power.status.get": "rest",
  "runtime.state.get": "rest",
  "voice.local.install": "rest",
  "voice.local.status": "rest",
  "voice.setup": "rest",
  "voice.wake.model.get": "rest",
  "voice.wake.provision": "rest",
  "voice.wake.status": "rest",
  "hooks.trace.post": "ws-invoke",
  "inbound.telegram.cancel": "rest",
  "inbound.telegram.configure": "rest",
  "inbound.telegram.decide": "rest",
  "inbound.telegram.list": "rest",
  "inbound.telegram.read": "rest",
  "inbound.telegram.release": "rest",
  "inbound.telegram.revoke": "rest",
  "inbound.telegram.status": "rest",
  "intelligence.snapshot": "rest",
  "judgment.battery.run": "rest",
  "homeassistant.homeGraph.askHomeGraph": "rest",
  "homeassistant.homeGraph.browse": "rest",
  "homeassistant.homeGraph.export": "rest",
  "homeassistant.homeGraph.generateHomeGraphPacket": "rest",
  "homeassistant.homeGraph.generateRoomPage": "rest",
  "homeassistant.homeGraph.import": "rest",
  "homeassistant.homeGraph.ingestHomeGraphArtifact": "rest",
  "homeassistant.homeGraph.ingestHomeGraphNote": "rest",
  "homeassistant.homeGraph.ingestHomeGraphUrl": "rest",
  "homeassistant.homeGraph.linkHomeGraphKnowledge": "rest",
  "homeassistant.homeGraph.listHomeGraphIssues": "rest",
  "homeassistant.homeGraph.map": "rest",
  "homeassistant.homeGraph.pages.list": "rest",
  "homeassistant.homeGraph.refinement.run": "rest",
  "homeassistant.homeGraph.refinement.task.cancel": "rest",
  "homeassistant.homeGraph.refinement.task.get": "rest",
  "homeassistant.homeGraph.refinement.tasks.list": "rest",
  "homeassistant.homeGraph.refreshDevicePassport": "rest",
  "homeassistant.homeGraph.reindex": "rest",
  "homeassistant.homeGraph.reset": "rest",
  "homeassistant.homeGraph.reviewHomeGraphFact": "rest",
  "homeassistant.homeGraph.sources.list": "rest",
  "homeassistant.homeGraph.status": "rest",
  "homeassistant.homeGraph.syncHomeGraph": "rest",
  "homeassistant.homeGraph.unlinkHomeGraphKnowledge": "rest",
  "knowledge.ask": "rest",
  "knowledge.candidate.decide": "rest",
  "knowledge.candidate.get": "rest",
  "knowledge.candidates.list": "rest",
  "knowledge.connector.doctor": "rest",
  "knowledge.connector.get": "rest",
  "knowledge.connectors.list": "rest",
  "knowledge.extraction.get": "rest",
  "knowledge.extractions.list": "rest",
  "knowledge.graphql.mutate": "rest",
  "knowledge.graphql.query": "rest",
  "knowledge.graphql.schema": "rest",
  "knowledge.ingest.artifact": "rest",
  "knowledge.ingest.bookmarks": "rest",
  "knowledge.ingest.browserHistory": "rest",
  "knowledge.ingest.connector": "rest",
  "knowledge.ingest.url": "rest",
  "knowledge.ingest.urls": "rest",
  "knowledge.issue.review": "rest",
  "knowledge.issues.list": "rest",
  "knowledge.item.get": "rest",
  "knowledge.job-run.cancel": "rest",
  "knowledge.job-runs.list": "rest",
  "knowledge.job.get": "rest",
  "knowledge.job.run": "rest",
  "knowledge.jobs.list": "rest",
  "knowledge.lint": "rest",
  "knowledge.map": "rest",
  "knowledge.nodes.list": "rest",
  "knowledge.packet": "rest",
  "knowledge.projection.materialize": "rest",
  "knowledge.projection.render": "rest",
  "knowledge.projections.list": "rest",
  "knowledge.refinement.run": "rest",
  "knowledge.refinement.task.cancel": "rest",
  "knowledge.refinement.task.get": "rest",
  "knowledge.refinement.tasks.list": "rest",
  "knowledge.reindex": "rest",
  "knowledge.report.get": "rest",
  "knowledge.reports.list": "rest",
  "knowledge.schedule.delete": "rest",
  "knowledge.schedule.enable": "rest",
  "knowledge.schedule.get": "rest",
  "knowledge.schedule.save": "rest",
  "knowledge.schedules.list": "rest",
  "knowledge.search": "rest",
  "knowledge.source.extraction.get": "rest",
  "knowledge.sources.list": "rest",
  "knowledge.status": "rest",
  "knowledge.usage.list": "rest",
  "projectPlanning.decisions.list": "rest",
  "projectPlanning.decisions.record": "rest",
  "projectPlanning.language.get": "rest",
  "projectPlanning.state.get": "rest",
  "projectPlanning.status": "rest",
  "projectPlanning.workPlan.clearCompleted": "rest",
  "projectPlanning.workPlan.snapshot": "rest",
  "projectPlanning.workPlan.task.create": "rest",
  "projectPlanning.workPlan.task.delete": "rest",
  "projectPlanning.workPlan.task.get": "rest",
  "projectPlanning.workPlan.task.status": "rest",
  "projectPlanning.workPlan.task.update": "rest",
  "projectPlanning.workPlan.tasks.list": "rest",
  "projectPlanning.workPlan.tasks.reorder": "rest",
  "mcp.config.get": "rest",
  "mcp.servers.list": "rest",
  "mcp.servers.oauth.authenticate": "rest",
  "mcp.servers.oauth.discovery.get": "rest",
  "mcp.servers.quarantine.accept": "rest",
  "mcp.servers.reload": "rest",
  "mcp.servers.remove": "rest",
  "mcp.servers.reveal": "rest",
  "mcp.servers.role.set": "rest",
  "mcp.servers.tools.block": "rest",
  "mcp.servers.tools.exempt": "rest",
  "mcp.servers.tools.repin": "rest",
  "mcp.servers.tools.unblock": "rest",
  "mcp.servers.tools.unexempt": "rest",
  "mcp.servers.trust.set": "rest",
  "mcp.servers.upsert": "rest",
  "mcp.tools.drifted.list": "rest",
  "mcp.tools.list": "rest",
  "media.analyze": "rest",
  "media.collect": "rest",
  "media.generate": "rest",
  "media.providers.list": "rest",
  "media.transform": "rest",
  "multimodal.analyze": "rest",
  "multimodal.packet": "rest",
  "multimodal.providers.list": "rest",
  "multimodal.status": "rest",
  "multimodal.writeback": "rest",
  "memory.consolidation.decide": "ws-invoke",
  "memory.consolidation.receipts": "rest",
  "memory.doctor": "rest",
  "memory.embeddings.default.set": "rest",
  "memory.projections.get": "rest",
  "memory.projections.list": "rest",
  "memory.records.add": "rest",
  "memory.records.delete": "rest",
  "memory.records.export": "rest",
  "memory.records.get": "rest",
  "memory.records.import": "rest",
  "memory.records.links.add": "rest",
  "memory.records.links.list": "rest",
  "memory.records.list": "rest",
  "memory.records.search": "rest",
  "memory.records.search-semantic": "rest",
  "memory.records.update": "rest",
  "memory.records.update-review": "rest",
  "memory.review-queue": "rest",
  "memory.snapshots.list": "rest",
  "memory.snapshots.restore": "rest",
  "memory.vector.rebuild": "rest",
  "memory.vector.stats": "rest",
  "occasions.acknowledge": "rest",
  "occasions.answer": "rest",
  "occasions.confirm": "rest",
  "occasions.conflict.resolve": "rest",
  "occasions.gifts": "rest",
  "occasions.interview.answer": "rest",
  "occasions.interview.get": "rest",
  "occasions.interview.record": "rest",
  "occasions.list": "rest",
  "occasions.pending": "rest",
  "occasions.plans.confirm": "rest",
  "occasions.plans.list": "rest",
  "occasions.plans.propose": "rest",
  "occasions.plans.remove": "rest",
  "occasions.plans.update": "rest",
  "occasions.propose": "rest",
  "occasions.remove": "rest",
  "occasions.state": "rest",
  "occasions.sweep": "rest",
  "occasions.update": "rest",
  "pairing.handoff.complete": "ws-invoke",
  "pairing.handoff.create": "ws-invoke",
  "pairing.outsideAgent.issue": "ws-invoke",
  "pairing.posture.get": "ws-invoke",
  "pairing.serve.network": "ws-invoke",
  "pairing.tokens.create": "ws-invoke",
  "pairing.tokens.delete": "ws-invoke",
  "pairing.tokens.list": "ws-invoke",
  "pairing.tokens.migrate": "ws-invoke",
  "pairing.tokens.rename": "ws-invoke",
  "pairing.tokens.revokeShared": "ws-invoke",
  "panels.list": "rest",
  "panels.open": "rest",
  "payments.budget.status": "rest",
  "payments.cards.create": "rest",
  "payments.cards.delete": "rest",
  "payments.cards.list": "rest",
  "payments.checkout.approve": "rest",
  "payments.checkout.begin": "rest",
  "payments.purchase.approve": "rest",
  "payments.purchase.cancel": "rest",
  "payments.purchase.deny": "rest",
  "payments.purchase.reconcile": "rest",
  "payments.purchase.securityCode": "rest",
  "payments.purchase.status": "rest",
  "payments.purchases.list": "rest",
  "payments.standing.create": "rest",
  "payments.standing.delete": "rest",
  "payments.standing.list": "rest",
  "permissions.audit.post": "ws-invoke",
  "permissions.rules.delete": "ws-invoke",
  "permissions.rules.list": "ws-invoke",
  "principals.create": "rest",
  "principals.delete": "rest",
  "principals.get": "rest",
  "principals.list": "rest",
  "principals.resolve": "rest",
  "principals.update": "rest",
  "profile.append": "rest",
  "profile.forget": "rest",
  "profile.get": "rest",
  "profile.person": "rest",
  "profile.provenance": "rest",
  "profile.read": "rest",
  "profile.set": "rest",
  "profile.status": "rest",
  "profile.undo": "rest",
  "context.windows.learned.post": "ws-invoke",
  "harnesses.auth.cancel": "ws-invoke",
  "harnesses.auth.logout": "ws-invoke",
  "harnesses.auth.start": "ws-invoke",
  "harnesses.auth.status": "ws-invoke",
  "harnesses.auth.submitCode": "ws-invoke",
  "harnesses.models": "ws-invoke",
  "harnesses.usage": "ws-invoke",
  "models.current.get": "rest",
  "models.current.set": "rest",
  "models.list": "rest",
  "models.refresh": "rest",
  "providers.apiKey.set": "ws-invoke",
  "providers.get": "rest",
  "providers.list": "rest",
  "providers.subscription.signIn.begin": "ws-invoke",
  "providers.subscription.signIn.finish": "ws-invoke",
  "providers.usage.get": "rest",
  "push.subscriptions.create": "ws-invoke",
  "push.subscriptions.delete": "ws-invoke",
  "push.subscriptions.list": "ws-invoke",
  "push.subscriptions.reconcile": "ws-invoke",
  "push.subscriptions.verify": "ws-invoke",
  "push.vapid.get": "ws-invoke",
  "quota.fanout.get": "ws-invoke",
  "quota.snapshot.get": "ws-invoke",
  "stepup.challenge.mint": "rest",
  "stepup.credentials.list": "rest",
  "stepup.credentials.register": "rest",
  "stepup.credentials.remove": "rest",
  "remote.backends.list": "rest",
  "remote.backends.register": "rest",
  "remote.backends.remove": "rest",
  "remote.node_host.contract": "rest",
  "remote.pair.requests.approve": "rest",
  "remote.pair.requests.list": "rest",
  "remote.pair.requests.reject": "rest",
  "remote.peers.disconnect": "rest",
  "remote.peers.get": "rest",
  "remote.peers.invoke": "rest",
  "remote.peers.list": "rest",
  "remote.peers.token.revoke": "rest",
  "remote.peers.token.rotate": "rest",
  "remote.snapshot": "rest",
  "remote.work.cancel": "rest",
  "remote.work.list": "rest",
  "secureAddress.get": "ws-invoke",
  "secureAddress.reissue": "ws-invoke",
  "secureAddress.replaceAuthority": "ws-invoke",
  "secureAddress.serve": "ws-invoke",
  "secureAddress.set": "ws-invoke",
  "tailscale.get": "ws-invoke",
  "tailscale.serve.run": "ws-invoke",
  "tailscale.serve.stop": "ws-invoke",
  "review.snapshot": "rest",
  "rewind.apply": "ws-invoke",
  "rewind.conversation.host.register": "ws-invoke",
  "rewind.conversation.host.release": "ws-invoke",
  "rewind.conversation.hosts.list": "ws-invoke",
  "rewind.conversation.requests.answer": "ws-invoke",
  "rewind.conversation.requests.take": "ws-invoke",
  "rewind.plan": "ws-invoke",
  "rewind.undo": "ws-invoke",
  "routes.bindings.create": "rest",
  "routes.bindings.delete": "rest",
  "routes.bindings.list": "rest",
  "routes.bindings.update": "rest",
  "routes.snapshot": "rest",
  "surfaces.list": "rest",
  "devices.artifacts.delete": "rest",
  "devices.artifacts.list": "rest",
  "devices.artifacts.read": "rest",
  "devices.capability.request": "rest",
  "devices.grants.list": "rest",
  "devices.grants.revoke": "rest",
  "devices.housekeeping.run": "rest",
  "devices.nodes.list": "rest",
  "runtime.metrics.get": "rest",
  "scheduler.capacity": "rest",
  "services.install": "rest",
  "services.restart": "rest",
  "services.start": "rest",
  "services.status": "rest",
  "services.stop": "rest",
  "services.uninstall": "rest",
  "sessions.changes.get": "ws-invoke",
  "sessions.checkpoints.changed": "ws-invoke",
  "sessions.close": "rest",
  "sessions.contextUsage.get": "rest",
  "sessions.create": "rest",
  "sessions.delete": "rest",
  "sessions.detach": "rest",
  "sessions.followUp": "rest",
  "sessions.get": "rest",
  "sessions.hosted.attach": "ws-invoke",
  "sessions.hosted.create": "ws-invoke",
  "sessions.hosted.detach": "ws-invoke",
  "sessions.hosted.history": "ws-invoke",
  "sessions.hosted.kill": "ws-invoke",
  "sessions.hosted.list": "ws-invoke",
  "sessions.hosted.share": "ws-invoke",
  "sessions.hosted.unshare": "ws-invoke",
  "sessions.hosted.workspaces": "ws-invoke",
  "sessions.inputs.cancel": "rest",
  "sessions.inputs.deliver": "rest",
  "sessions.inputs.list": "rest",
  "sessions.integration.snapshot": "rest",
  "sessions.list": "rest",
  "sessions.messages.create": "rest",
  "sessions.messages.list": "rest",
  "sessions.permissionMode.get": "rest",
  "sessions.permissionMode.set": "rest",
  "sessions.queuedMessages.delete": "rest",
  "sessions.queuedMessages.edit": "rest",
  "sessions.queuedMessages.list": "rest",
  "sessions.register": "rest",
  "sessions.reopen": "rest",
  "sessions.search": "ws-invoke",
  "sessions.steer": "rest",
  "sessions.toolCalls.cancel": "rest",
  "sessions.turns.cancel": "rest",
  "security.settings": "rest",
  "settings.snapshot": "rest",
  "skills.create": "rest",
  "skills.delete": "rest",
  "skills.get": "rest",
  "skills.list": "rest",
  "skills.update": "rest",
  "tasks.cancel": "rest",
  "tasks.create": "rest",
  "tasks.get": "rest",
  "tasks.list": "rest",
  "tasks.retry": "rest",
  "tasks.status": "rest",
  "telemetry.errors.list": "rest",
  "telemetry.events.list": "rest",
  "telemetry.metrics.get": "rest",
  "telemetry.otlp.logs": "rest",
  "telemetry.otlp.metrics": "rest",
  "telemetry.otlp.traces": "rest",
  "telemetry.snapshot": "rest",
  "telemetry.stream": "rest",
  "telemetry.traces.list": "rest",
  "voice.providers.list": "rest",
  "voice.realtime.session": "rest",
  "voice.status": "rest",
  "voice.stt": "rest",
  "voice.tts": "rest",
  "voice.tts.stream": "rest",
  "voice.voices.list": "rest",
  "watchers.create": "rest",
  "watchers.delete": "rest",
  "watchers.list": "rest",
  "watchers.run": "rest",
  "watchers.start": "rest",
  "watchers.stop": "rest",
  "watchers.triggers.cancel": "ws-invoke",
  "watchers.triggers.create": "ws-invoke",
  "watchers.triggers.grant.list": "ws-invoke",
  "watchers.triggers.grant.register": "ws-invoke",
  "watchers.triggers.history": "ws-invoke",
  "watchers.triggers.list": "ws-invoke",
  "watchers.triggers.preview": "ws-invoke",
  "watchers.triggers.reset": "ws-invoke",
  "watchers.triggers.status": "ws-invoke",
  "watchers.update": "rest",
  "web_search.providers.list": "rest",
  "web_search.query": "rest",
  "work.branch.discard": "rest",
  "work.branch.merge": "rest",
  "work.list": "rest",
  "work.plan.approve": "rest",
  "work.plan.discard": "rest",
  "work.plan.redo": "rest",
  "work.plan.step.drop": "rest",
  "work.plan.step.edit": "rest",
  "work.plan.step.move": "rest",
  "work.target": "rest",
  "workLedger.execution.cancel": "rest",
  "workLedger.execution.resume": "rest",
  "workLedger.execution.start": "rest",
  "workLedger.execution.status": "rest",
  "workLedger.history": "rest",
  "workLedger.intake.admit": "rest",
  "workLedger.intake.cancel": "rest",
  "workLedger.intake.capture": "rest",
  "workLedger.intake.get": "rest",
  "workLedger.intake.resume": "rest",
  "workLedger.project": "rest",
  "workLedger.snapshot": "rest",
  "workLedger.submission.get": "rest",
  "workLedger.submit": "rest",
  "workLedger.turn.cancel": "rest",
  "workLedger.turn.session": "rest",
  "workLedger.turn.start": "rest",
  "workLedger.turn.startAgent": "rest",
  "workLedger.turn.status": "rest",
  "workspaces.projects.list": "ws-invoke",
  "workspaces.registrations.add": "rest",
  "workspaces.registrations.list": "rest",
  "workspaces.registrations.remove": "rest",
  "workspaces.resolve": "rest",
  "worktrees.discard": "ws-invoke",
  "worktrees.setup.run": "ws-invoke",
  "worktrees.snapshot": "rest"
} as const;

/**
 * Schema-valid input/output sample per method, generated from the contract's
 * own JSON Schemas (the Stage-B fixture generator). Consumers cross-check
 * their bridge types against these instead of hand-authoring fixtures.
 */
export const WEBUI_METHOD_SAMPLES: Readonly<Record<string, WebuiMethodSample>> = {
  "accounts.snapshot": {
    "input": {},
    "output": {
      "capturedAt": 0,
      "providers": [
        {
          "providerId": "sample",
          "active": false,
          "modelCount": 0,
          "configured": false,
          "oauthReady": false,
          "pendingLogin": false,
          "availableRoutes": [
            "api-key"
          ],
          "preferredRoute": "api-key",
          "activeRoute": "api-key",
          "activeRouteReason": "sample",
          "authFreshness": "healthy",
          "fallbackRoute": "api-key",
          "fallbackRisk": "sample",
          "expiresAt": 0,
          "tokenType": "sample",
          "notes": [
            "sample"
          ],
          "usageWindows": [
            {
              "label": "sample",
              "detail": "sample"
            }
          ],
          "issues": [
            "sample"
          ],
          "recommendedActions": [
            {
              "description": "sample",
              "command": {
                "name": "sample",
                "args": [
                  "sample"
                ]
              }
            }
          ],
          "routeRecords": [
            {
              "route": "api-key",
              "usable": false,
              "freshness": "healthy",
              "detail": "sample",
              "issues": [
                "sample"
              ]
            }
          ]
        }
      ],
      "configuredCount": 0,
      "issueCount": 0
    }
  },
  "acp.agents.list": {
    "input": null,
    "output": {
      "agents": [
        {
          "id": "sample",
          "title": "sample",
          "binaryPath": "sample",
          "args": [
            "sample"
          ]
        }
      ]
    }
  },
  "acp.sessions.create": {
    "input": {
      "agentId": "sample",
      "cwd": "sample",
      "title": "sample",
      "prompt": "sample"
    },
    "output": {
      "hosted": {
        "id": "sample",
        "agentId": "sample",
        "title": "sample",
        "binaryPath": "sample",
        "cwd": "sample",
        "state": "starting",
        "startedAt": 0,
        "completedAt": 0,
        "sessionId": "sample",
        "progress": "sample",
        "progressAt": 0,
        "error": {
          "binary": "sample",
          "stage": "spawn",
          "message": "sample"
        },
        "lastRefusal": {
          "at": 0,
          "reason": "sample"
        },
        "promptCount": 0
      },
      "started": false
    }
  },
  "harnesses.list": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "harnesses": [
        {
          "id": "native",
          "title": "sample",
          "transport": "native",
          "available": false,
          "binaryPath": "sample",
          "setupNote": "sample"
        }
      ],
      "activeHarness": "native",
      "sessionId": "sample"
    }
  },
  "harnesses.select": {
    "input": {
      "sessionId": "sample",
      "harness": "native"
    },
    "output": {
      "sessionId": "sample",
      "harness": "native",
      "previousHarness": "native",
      "available": false,
      "binaryPath": "sample"
    }
  },
  "approvals.approve": {
    "input": {
      "approvalId": "sample",
      "expectedRevision": 0,
      "disposition": "approved",
      "note": "sample",
      "remember": false,
      "selectedHunks": [
        0
      ],
      "rememberTier": "session",
      "reason": "sample",
      "modifiedArgs": {}
    },
    "output": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.cancel": {
    "input": {
      "approvalId": "sample",
      "expectedRevision": 0,
      "note": "sample",
      "remember": false,
      "release": false,
      "holdId": "sample"
    },
    "output": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.claim": {
    "input": {
      "approvalId": "sample",
      "expectedRevision": 0,
      "note": "sample",
      "remember": false
    },
    "output": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.deny": {
    "input": {
      "approvalId": "sample",
      "expectedRevision": 0,
      "disposition": "denied",
      "note": "sample",
      "remember": false,
      "rememberTier": "session",
      "reason": "sample"
    },
    "output": {
      "applied": false,
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      },
      "recorded": {
        "approved": false,
        "rememberTier": "session",
        "reasonStored": false,
        "modifiedArgsDelivered": false
      }
    }
  },
  "approvals.list": {
    "input": {
      "approvalId": "sample"
    },
    "output": {
      "awaitingDecision": false,
      "mode": "ask-me",
      "lastDecision": {
        "callId": "sample",
        "toolName": "sample",
        "category": "read",
        "machineState": "check_boundary",
        "outcome": "approved",
        "reason": "boundary_judgment_input",
        "sourceLayer": "boundary",
        "persisted": false,
        "classification": "sample",
        "riskLevel": "low",
        "summary": "sample",
        "decidedAt": 0
      },
      "approvalCount": 0,
      "denialCount": 0,
      "promptCount": 0,
      "totalChecks": 0,
      "approvals": [
        {
          "id": "sample",
          "callId": "sample",
          "sessionId": "sample",
          "routeId": "sample",
          "status": "pending",
          "request": {
            "callId": "sample",
            "tool": "sample",
            "args": {},
            "category": "read",
            "analysis": {
              "classification": "sample",
              "riskLevel": "low",
              "summary": "sample",
              "reasons": [
                "sample"
              ],
              "target": "sample",
              "targetKind": "command",
              "surface": "filesystem",
              "blastRadius": "local",
              "sideEffects": [
                "sample"
              ],
              "host": "sample",
              "riskFamily": "sample",
              "reading": {
                "family": "sample",
                "stakes": "low",
                "facts": {
                  "mutates": false,
                  "outward": false,
                  "secrets": false,
                  "irreversible": false,
                  "beyondProject": false,
                  "weakensSecurity": false,
                  "obfuscated": false
                },
                "uncertain": [
                  "sample"
                ]
              }
            },
            "workingDirectory": "sample",
            "attribution": {
              "kind": "background-agent",
              "agentId": "sample",
              "template": "sample"
            },
            "rememberOptions": [
              {
                "tier": "session",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "ownerOnly": "spend-over-limit"
          },
          "createdAt": 0,
          "updatedAt": 0,
          "claimedBy": "sample",
          "claimedAt": 0,
          "resolvedAt": 0,
          "resolvedBy": "sample",
          "decision": {
            "approved": false,
            "remember": false,
            "rememberTier": "session",
            "reason": "sample",
            "modifiedArgs": {},
            "disposition": "approved",
            "argsDigest": "sample",
            "relayRequestId": "sample"
          },
          "expiresAt": 0,
          "revision": 0,
          "sequence": 0,
          "homeNode": "sample",
          "requester": {
            "kind": "in-process",
            "holds": [
              {
                "id": "sample",
                "releasedAt": 0,
                "process": "sample"
              }
            ]
          },
          "cause": "requester-left",
          "metadata": {},
          "audit": [
            {
              "id": "sample",
              "action": "created",
              "actor": "sample",
              "actorSurface": "sample",
              "actorNode": "sample",
              "createdAt": 0,
              "note": "sample",
              "relayRequestId": "sample"
            }
          ],
          "reading": {
            "ref": {
              "node": "sample",
              "id": "sample"
            },
            "revision": 0,
            "sequence": 0,
            "phase": "waiting",
            "status": "pending",
            "reason": "waiting-for-approver",
            "waitingOn": {
              "who": "owner",
              "claimedBy": "sample",
              "homeNode": "sample",
              "homeReachable": false
            },
            "deadline": {
              "expiresAt": 0,
              "remainingMs": 0
            },
            "allowedActions": [
              "claim"
            ],
            "refusedActions": [
              {
                "action": "claim",
                "code": "sample",
                "reason": "sample"
              }
            ],
            "decision": {
              "disposition": "approved",
              "by": "sample",
              "surface": "sample",
              "node": "sample",
              "at": 0,
              "cause": "requester-left"
            },
            "receipt": {
              "state": "delivered",
              "reason": "sample"
            },
            "requester": {
              "kind": "in-process",
              "principal": "sample",
              "surface": "sample",
              "mine": false
            },
            "work": {
              "state": "not-reported",
              "callId": "sample",
              "sessionId": "sample"
            },
            "next": [
              {
                "move": "wait",
                "text": "sample"
              }
            ]
          },
          "presentation": {
            "kind": "run-command",
            "mark": "ask",
            "question": "sample",
            "place": {
              "short": "sample",
              "full": "sample"
            },
            "subject": {
              "kind": "command",
              "lines": [
                "sample"
              ]
            },
            "body": "sample",
            "consequence": {
              "text": "sample",
              "withPlace": "sample",
              "tone": "plain"
            },
            "weakensSafety": false,
            "choices": [
              {
                "id": "sample",
                "label": "sample",
                "key": "sample",
                "default": false,
                "danger": false,
                "value": "sample",
                "said": "sample"
              }
            ],
            "remember": {
              "offered": false,
              "tiers": [
                {
                  "tier": "sample",
                  "label": "sample",
                  "detail": "sample"
                }
              ],
              "why": "sample"
            },
            "typeToRefuse": false,
            "countdown": {
              "verb": "sample",
              "at": 0
            },
            "origin": {
              "sessionTitle": "sample",
              "by": "sample"
            },
            "why": "sample",
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ],
            "title": "sample"
          }
        }
      ]
    }
  },
  "approvals.raise": {
    "input": {
      "request": {
        "callId": "sample",
        "tool": "sample",
        "args": {},
        "category": "read",
        "analysis": {
          "classification": "sample",
          "riskLevel": "low",
          "summary": "sample",
          "reasons": [
            "sample"
          ],
          "target": "sample",
          "targetKind": "command",
          "surface": "filesystem",
          "blastRadius": "local",
          "sideEffects": [
            "sample"
          ],
          "host": "sample",
          "riskFamily": "sample",
          "reading": {
            "family": "sample",
            "stakes": "low",
            "facts": {
              "mutates": false,
              "outward": false,
              "secrets": false,
              "irreversible": false,
              "beyondProject": false,
              "weakensSecurity": false,
              "obfuscated": false
            },
            "uncertain": [
              "sample"
            ]
          }
        },
        "workingDirectory": "sample",
        "attribution": {
          "kind": "background-agent",
          "agentId": "sample",
          "template": "sample"
        },
        "rememberOptions": [
          {
            "tier": "session",
            "label": "sample",
            "detail": "sample"
          }
        ],
        "ownerOnly": "spend-over-limit"
      },
      "sessionId": "sample",
      "routeId": "sample",
      "metadata": {},
      "timeoutMs": 0,
      "waitMs": 0
    },
    "output": {
      "approvalId": "sample",
      "approval": {
        "id": "sample",
        "callId": "sample",
        "sessionId": "sample",
        "routeId": "sample",
        "status": "pending",
        "request": {
          "callId": "sample",
          "tool": "sample",
          "args": {},
          "category": "read",
          "analysis": {
            "classification": "sample",
            "riskLevel": "low",
            "summary": "sample",
            "reasons": [
              "sample"
            ],
            "target": "sample",
            "targetKind": "command",
            "surface": "filesystem",
            "blastRadius": "local",
            "sideEffects": [
              "sample"
            ],
            "host": "sample",
            "riskFamily": "sample",
            "reading": {
              "family": "sample",
              "stakes": "low",
              "facts": {
                "mutates": false,
                "outward": false,
                "secrets": false,
                "irreversible": false,
                "beyondProject": false,
                "weakensSecurity": false,
                "obfuscated": false
              },
              "uncertain": [
                "sample"
              ]
            }
          },
          "workingDirectory": "sample",
          "attribution": {
            "kind": "background-agent",
            "agentId": "sample",
            "template": "sample"
          },
          "rememberOptions": [
            {
              "tier": "session",
              "label": "sample",
              "detail": "sample"
            }
          ],
          "ownerOnly": "spend-over-limit"
        },
        "createdAt": 0,
        "updatedAt": 0,
        "claimedBy": "sample",
        "claimedAt": 0,
        "resolvedAt": 0,
        "resolvedBy": "sample",
        "decision": {
          "approved": false,
          "remember": false,
          "rememberTier": "session",
          "reason": "sample",
          "modifiedArgs": {},
          "disposition": "approved",
          "argsDigest": "sample",
          "relayRequestId": "sample"
        },
        "expiresAt": 0,
        "revision": 0,
        "sequence": 0,
        "homeNode": "sample",
        "requester": {
          "kind": "in-process",
          "holds": [
            {
              "id": "sample",
              "releasedAt": 0,
              "process": "sample"
            }
          ]
        },
        "cause": "requester-left",
        "metadata": {},
        "audit": [
          {
            "id": "sample",
            "action": "created",
            "actor": "sample",
            "actorSurface": "sample",
            "actorNode": "sample",
            "createdAt": 0,
            "note": "sample",
            "relayRequestId": "sample"
          }
        ]
      },
      "reading": {
        "ref": {
          "node": "sample",
          "id": "sample"
        },
        "revision": 0,
        "sequence": 0,
        "phase": "waiting",
        "status": "pending",
        "reason": "waiting-for-approver",
        "waitingOn": {
          "who": "owner",
          "claimedBy": "sample",
          "homeNode": "sample",
          "homeReachable": false
        },
        "deadline": {
          "expiresAt": 0,
          "remainingMs": 0
        },
        "allowedActions": [
          "claim"
        ],
        "refusedActions": [
          {
            "action": "claim",
            "code": "sample",
            "reason": "sample"
          }
        ],
        "decision": {
          "disposition": "approved",
          "by": "sample",
          "surface": "sample",
          "node": "sample",
          "at": 0,
          "cause": "requester-left"
        },
        "receipt": {
          "state": "delivered",
          "reason": "sample"
        },
        "requester": {
          "kind": "in-process",
          "principal": "sample",
          "surface": "sample",
          "mine": false
        },
        "work": {
          "state": "not-reported",
          "callId": "sample",
          "sessionId": "sample"
        },
        "next": [
          {
            "move": "wait",
            "text": "sample"
          }
        ]
      },
      "coalesced": false,
      "decided": false,
      "holdId": "sample"
    }
  },
  "inbox.answer": {
    "input": {
      "itemId": "sample",
      "option": "sample",
      "text": "sample",
      "expectedRevision": 0
    },
    "output": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "inbox.delivery": {
    "input": {
      "itemId": "sample",
      "state": "delivered",
      "reason": "sample"
    },
    "output": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "inbox.list": {
    "input": {
      "itemId": "sample",
      "status": "open",
      "kinds": [
        "approval"
      ],
      "sessionId": "sample",
      "limit": 0,
      "cursor": "sample"
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "kind": "approval",
          "status": "open",
          "sessionId": "sample",
          "title": "sample",
          "detail": "sample",
          "options": [
            "sample"
          ],
          "askedBy": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "answer": {
            "option": "sample",
            "text": "sample"
          },
          "answeredBy": {
            "actor": "sample",
            "surface": "sample",
            "owner": false
          },
          "closedAt": 0,
          "withdrawnReason": "sample",
          "key": "sample",
          "metadata": {},
          "delivery": {
            "state": "delivered",
            "to": "sample",
            "reason": "sample"
          },
          "revision": 0,
          "reading": {
            "ref": {
              "node": "sample",
              "id": "sample"
            },
            "revision": 0,
            "sequence": 0,
            "phase": "waiting",
            "status": "pending",
            "reason": "waiting-for-approver",
            "waitingOn": {
              "who": "owner",
              "claimedBy": "sample",
              "homeNode": "sample",
              "homeReachable": false
            },
            "deadline": {
              "expiresAt": 0,
              "remainingMs": 0
            },
            "allowedActions": [
              "claim"
            ],
            "refusedActions": [
              {
                "action": "claim",
                "code": "sample",
                "reason": "sample"
              }
            ],
            "decision": {
              "disposition": "approved",
              "by": "sample",
              "surface": "sample",
              "node": "sample",
              "at": 0,
              "cause": "requester-left"
            },
            "receipt": {
              "state": "delivered",
              "reason": "sample"
            },
            "requester": {
              "kind": "in-process",
              "principal": "sample",
              "surface": "sample",
              "mine": false
            },
            "work": {
              "state": "not-reported",
              "callId": "sample",
              "sessionId": "sample"
            },
            "next": [
              {
                "move": "wait",
                "text": "sample"
              }
            ]
          },
          "presentation": {
            "kind": "run-command",
            "mark": "ask",
            "question": "sample",
            "place": {
              "short": "sample",
              "full": "sample"
            },
            "subject": {
              "kind": "command",
              "lines": [
                "sample"
              ]
            },
            "body": "sample",
            "consequence": {
              "text": "sample",
              "withPlace": "sample",
              "tone": "plain"
            },
            "weakensSafety": false,
            "choices": [
              {
                "id": "sample",
                "label": "sample",
                "key": "sample",
                "default": false,
                "danger": false,
                "value": "sample",
                "said": "sample"
              }
            ],
            "remember": {
              "offered": false,
              "tiers": [
                {
                  "tier": "sample",
                  "label": "sample",
                  "detail": "sample"
                }
              ],
              "why": "sample"
            },
            "typeToRefuse": false,
            "countdown": {
              "verb": "sample",
              "at": 0
            },
            "origin": {
              "sessionTitle": "sample",
              "by": "sample"
            },
            "why": "sample",
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ],
            "title": "sample"
          }
        }
      ],
      "revision": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "inbox.post": {
    "input": {
      "kind": "question",
      "title": "sample",
      "detail": "sample",
      "options": [
        "sample"
      ],
      "sessionId": "sample",
      "askedBy": "sample",
      "key": "sample",
      "expiresAt": 0,
      "metadata": {}
    },
    "output": {
      "created": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      }
    }
  },
  "inbox.withdraw": {
    "input": {
      "itemId": "sample",
      "reason": "sample"
    },
    "output": {
      "applied": false,
      "item": {
        "id": "sample",
        "kind": "approval",
        "status": "open",
        "sessionId": "sample",
        "title": "sample",
        "detail": "sample",
        "options": [
          "sample"
        ],
        "askedBy": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "answer": {
          "option": "sample",
          "text": "sample"
        },
        "answeredBy": {
          "actor": "sample",
          "surface": "sample",
          "owner": false
        },
        "closedAt": 0,
        "withdrawnReason": "sample",
        "key": "sample",
        "metadata": {},
        "delivery": {
          "state": "delivered",
          "to": "sample",
          "reason": "sample"
        },
        "revision": 0,
        "reading": {
          "ref": {
            "node": "sample",
            "id": "sample"
          },
          "revision": 0,
          "sequence": 0,
          "phase": "waiting",
          "status": "pending",
          "reason": "waiting-for-approver",
          "waitingOn": {
            "who": "owner",
            "claimedBy": "sample",
            "homeNode": "sample",
            "homeReachable": false
          },
          "deadline": {
            "expiresAt": 0,
            "remainingMs": 0
          },
          "allowedActions": [
            "claim"
          ],
          "refusedActions": [
            {
              "action": "claim",
              "code": "sample",
              "reason": "sample"
            }
          ],
          "decision": {
            "disposition": "approved",
            "by": "sample",
            "surface": "sample",
            "node": "sample",
            "at": 0,
            "cause": "requester-left"
          },
          "receipt": {
            "state": "delivered",
            "reason": "sample"
          },
          "requester": {
            "kind": "in-process",
            "principal": "sample",
            "surface": "sample",
            "mine": false
          },
          "work": {
            "state": "not-reported",
            "callId": "sample",
            "sessionId": "sample"
          },
          "next": [
            {
              "move": "wait",
              "text": "sample"
            }
          ]
        },
        "presentation": {
          "kind": "run-command",
          "mark": "ask",
          "question": "sample",
          "place": {
            "short": "sample",
            "full": "sample"
          },
          "subject": {
            "kind": "command",
            "lines": [
              "sample"
            ]
          },
          "body": "sample",
          "consequence": {
            "text": "sample",
            "withPlace": "sample",
            "tone": "plain"
          },
          "weakensSafety": false,
          "choices": [
            {
              "id": "sample",
              "label": "sample",
              "key": "sample",
              "default": false,
              "danger": false,
              "value": "sample",
              "said": "sample"
            }
          ],
          "remember": {
            "offered": false,
            "tiers": [
              {
                "tier": "sample",
                "label": "sample",
                "detail": "sample"
              }
            ],
            "why": "sample"
          },
          "typeToRefuse": false,
          "countdown": {
            "verb": "sample",
            "at": 0
          },
          "origin": {
            "sessionTitle": "sample",
            "by": "sample"
          },
          "why": "sample",
          "details": [
            {
              "label": "sample",
              "value": "sample"
            }
          ],
          "title": "sample"
        }
      },
      "delivery": {
        "state": "delivered",
        "to": "sample",
        "reason": "sample"
      },
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ],
        "retryable": false,
        "retryAfterMs": 0,
        "status": 0
      }
    }
  },
  "artifacts.content.get": {
    "input": {
      "artifactId": "sample",
      "download": "sample"
    },
    "output": {
      "contentType": "sample",
      "contentLength": 0
    }
  },
  "artifacts.create": {
    "input": {
      "dataBase64": "sample"
    },
    "output": {
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      }
    }
  },
  "artifacts.get": {
    "input": {
      "artifactId": "sample"
    },
    "output": {
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      }
    }
  },
  "artifacts.list": {
    "input": {},
    "output": {
      "artifacts": [
        {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ]
    }
  },
  "local_auth.bootstrap.delete": {
    "input": {},
    "output": {
      "removed": false
    }
  },
  "local_auth.sessions.delete": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "revoked": false
    }
  },
  "local_auth.status": {
    "input": {},
    "output": {
      "userStorePath": "sample",
      "bootstrapCredentialPath": "sample",
      "bootstrapCredentialPresent": false,
      "userCount": 0,
      "sessionCount": 0,
      "users": [
        {
          "username": "sample",
          "roles": [
            "sample"
          ],
          "scopes": [
            "sample"
          ]
        }
      ],
      "sessions": [
        {
          "id": "sample",
          "username": "sample",
          "expiresAt": 0
        }
      ]
    }
  },
  "local_auth.users.create": {
    "input": {
      "username": "sample",
      "password": "sample",
      "roles": [
        "sample"
      ],
      "scopes": [
        "sample"
      ]
    },
    "output": {
      "user": {
        "username": "sample",
        "roles": [
          "sample"
        ],
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "local_auth.users.delete": {
    "input": {
      "username": "sample"
    },
    "output": {
      "deleted": false
    }
  },
  "local_auth.users.password.rotate": {
    "input": {
      "username": "sample",
      "password": "sample"
    },
    "output": {
      "rotated": false
    }
  },
  "local_auth.users.scopes.set": {
    "input": {
      "username": "sample",
      "scopes": [
        "sample"
      ]
    },
    "output": {
      "user": {
        "username": "sample",
        "roles": [
          "sample"
        ],
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "authority.status": {
    "input": {},
    "output": {
      "readable": false,
      "nodeId": "sample",
      "groupId": "sample",
      "revision": 0,
      "digest": "sample",
      "revocationFloor": 0,
      "kinds": [
        {
          "kind": "sample",
          "live": 0,
          "revoked": 0
        }
      ],
      "behindOn": [
        "sample"
      ],
      "behind": false,
      "userConflicts": [
        {
          "username": "sample",
          "accounts": 0,
          "madeOn": [
            "sample"
          ]
        }
      ]
    }
  },
  "automation.heartbeat.list": {
    "input": {},
    "output": {
      "pending": [
        {
          "jobId": "sample",
          "jobName": "sample",
          "trigger": "scheduled",
          "dueRun": false,
          "attempt": 0,
          "queuedAt": 0,
          "reason": "sample"
        }
      ]
    }
  },
  "automation.heartbeat.run": {
    "input": {
      "source": "sample"
    },
    "output": {
      "processed": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "failed": [
        {
          "jobId": "sample",
          "error": "sample"
        }
      ],
      "pending": [
        {
          "jobId": "sample",
          "jobName": "sample",
          "trigger": "scheduled",
          "dueRun": false,
          "attempt": 0,
          "queuedAt": 0,
          "reason": "sample"
        }
      ],
      "checkedAt": 0
    }
  },
  "automation.integration.snapshot": {
    "input": {},
    "output": {
      "totals": {
        "jobs": 0,
        "enabled": 0,
        "paused": 0,
        "runs": 0
      },
      "jobs": [
        {
          "id": "sample",
          "name": "sample",
          "enabled": false,
          "status": "enabled",
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "runCount": 0,
          "failureCount": 0
        }
      ],
      "recentRuns": [
        {
          "id": "sample",
          "jobId": "sample",
          "status": "sample",
          "trigger": "sample",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "agentId": "sample",
          "error": "sample"
        }
      ]
    }
  },
  "automation.jobs.create": {
    "input": {
      "kind": "cron",
      "cron": "sample"
    },
    "output": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.jobs.delete": {
    "input": {
      "jobId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "removed": false,
      "id": "sample"
    }
  },
  "automation.jobs.disable": {
    "input": {
      "jobId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.jobs.enable": {
    "input": {
      "jobId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.jobs.list": {
    "input": {
      "limit": 0,
      "cursor": "sample"
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "jobs": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "emptyState": {
        "title": "sample",
        "body": "sample"
      }
    }
  },
  "automation.jobs.run": {
    "input": {
      "jobId": "sample"
    },
    "output": {
      "jobId": "sample",
      "runId": "sample",
      "agentId": "sample",
      "status": "sample"
    }
  },
  "automation.jobs.update": {
    "input": {
      "jobId": "sample",
      "expectedMutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "prompt": "sample",
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "model": "sample",
      "provider": "sample",
      "fallbackModels": [
        "sample"
      ],
      "executionIntent": {
        "riskClass": "safe",
        "requiresApproval": false,
        "networkPolicy": "inherit",
        "filesystemPolicy": "inherit"
      },
      "template": "sample",
      "target": {
        "kind": "isolated",
        "sessionId": "sample",
        "routeId": "sample",
        "threadId": "sample",
        "channelId": "sample",
        "surfaceKind": "tui",
        "pinnedSessionId": "sample",
        "preserveThread": false,
        "createIfMissing": false
      },
      "reasoningEffort": "sample",
      "thinking": "sample",
      "wakeMode": "sample",
      "timeoutMs": 0,
      "toolAllowlist": [
        "sample"
      ],
      "allowUnsafeExternalContent": false,
      "externalContentSource": "sample",
      "lightContext": false,
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "enabled": false,
      "deleteAfterRun": false,
      "metadata": {}
    },
    "output": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.runs.cancel": {
    "input": {
      "runId": "sample"
    },
    "output": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      }
    }
  },
  "automation.runs.get": {
    "input": {
      "runId": "sample"
    },
    "output": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      },
      "deliveries": [
        {
          "id": "sample",
          "runId": "sample",
          "jobId": "sample",
          "target": {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          },
          "status": "pending",
          "startedAt": 0,
          "endedAt": 0,
          "error": "sample",
          "responseId": "sample"
        }
      ]
    }
  },
  "automation.runs.list": {
    "input": {
      "limit": 0,
      "cursor": "sample",
      "since": 0
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "automation.runs.retry": {
    "input": {
      "runId": "sample"
    },
    "output": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "labels": [
          "sample"
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "status": "queued",
        "agentId": "sample",
        "triggeredBy": {
          "id": "sample",
          "kind": "schedule",
          "label": "sample",
          "surfaceKind": "tui",
          "routeId": "sample",
          "enabled": false,
          "createdAt": 0,
          "updatedAt": 0,
          "lastSeenAt": 0,
          "metadata": {}
        },
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "execution": {
          "prompt": "sample",
          "template": "sample",
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "modelProvider": "sample",
          "modelId": "sample",
          "fallbackModels": [
            "sample"
          ],
          "routing": {
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ]
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "reasoningEffort": "none",
          "thinking": "sample",
          "wakeMode": "next-heartbeat",
          "timeoutMs": 0,
          "maxAttempts": 0,
          "toolAllowlist": [
            "sample"
          ],
          "allowUnsafeExternalContent": false,
          "externalContentSource": "gmail",
          "lightContext": false,
          "workingDirectory": "sample"
        },
        "scheduleKind": "at",
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "durationMs": 0,
        "forceRun": false,
        "dueRun": false,
        "attempt": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "route": {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        },
        "continuationMode": "spawn",
        "executionIntent": {
          "mode": "spawn",
          "targetKind": "isolated"
        },
        "deliveryIds": [
          "sample"
        ],
        "deliveryAttempts": [
          {
            "id": "sample",
            "runId": "sample",
            "jobId": "sample",
            "target": {
              "kind": "none",
              "surfaceKind": "tui",
              "address": "sample",
              "routeId": "sample",
              "label": "sample"
            },
            "status": "pending",
            "startedAt": 0,
            "endedAt": 0,
            "error": "sample",
            "responseId": "sample"
          }
        ],
        "modelId": "sample",
        "providerId": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "result": "sample",
        "error": "sample",
        "cancelledReason": "sample",
        "metadata": {}
      }
    }
  },
  "automation.schedules.create": {
    "input": {
      "kind": "cron",
      "cron": "sample"
    },
    "output": {
      "id": "sample",
      "mutationRevision": "sample",
      "name": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "createdAt": 0,
      "updatedAt": 0,
      "status": "enabled",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "execution": {
        "prompt": "sample",
        "template": "sample",
        "target": {
          "kind": "isolated",
          "sessionId": "sample",
          "routeId": "sample",
          "threadId": "sample",
          "channelId": "sample",
          "surfaceKind": "tui",
          "pinnedSessionId": "sample",
          "preserveThread": false,
          "createIfMissing": false
        },
        "modelProvider": "sample",
        "modelId": "sample",
        "fallbackModels": [
          "sample"
        ],
        "routing": {
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ]
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "reasoningEffort": "none",
        "thinking": "sample",
        "wakeMode": "next-heartbeat",
        "timeoutMs": 0,
        "maxAttempts": 0,
        "toolAllowlist": [
          "sample"
        ],
        "allowUnsafeExternalContent": false,
        "externalContentSource": "gmail",
        "lightContext": false,
        "workingDirectory": "sample"
      },
      "delivery": {
        "mode": "none",
        "targets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "fallbackTargets": [
          {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          }
        ],
        "includeSummary": false,
        "includeLinks": false,
        "replyToRouteId": "sample"
      },
      "failure": {
        "action": "retry",
        "maxConsecutiveFailures": 0,
        "cooldownMs": 0,
        "retryPolicy": {
          "maxAttempts": 0,
          "delayMs": 0,
          "strategy": "fixed",
          "maxDelayMs": 0,
          "jitterMs": 0
        },
        "deadLetterRouteId": "sample",
        "disableAfterFailures": false,
        "notifyRouteId": "sample"
      },
      "source": {
        "id": "sample",
        "kind": "schedule",
        "label": "sample",
        "surfaceKind": "tui",
        "routeId": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "lastSeenAt": 0,
        "metadata": {}
      },
      "nextRunAt": 0,
      "lastRunAt": 0,
      "lastRunId": "sample",
      "lastOutcome": "delivered",
      "runCount": 0,
      "successCount": 0,
      "failureCount": 0,
      "pausedReason": "sample",
      "deleteAfterRun": false,
      "archivedAt": 0,
      "metadata": {}
    }
  },
  "automation.schedules.delete": {
    "input": {
      "scheduleId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "removed": false,
      "id": "sample"
    }
  },
  "automation.schedules.list": {
    "input": {},
    "output": {
      "jobs": [
        {
          "id": "sample",
          "mutationRevision": "sample",
          "name": "sample",
          "description": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "enabled",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "delivery": {
            "mode": "none",
            "targets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "fallbackTargets": [
              {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              }
            ],
            "includeSummary": false,
            "includeLinks": false,
            "replyToRouteId": "sample"
          },
          "failure": {
            "action": "retry",
            "maxConsecutiveFailures": 0,
            "cooldownMs": 0,
            "retryPolicy": {
              "maxAttempts": 0,
              "delayMs": 0,
              "strategy": "fixed",
              "maxDelayMs": 0,
              "jitterMs": 0
            },
            "deadLetterRouteId": "sample",
            "disableAfterFailures": false,
            "notifyRouteId": "sample"
          },
          "source": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "nextRunAt": 0,
          "lastRunAt": 0,
          "lastRunId": "sample",
          "lastOutcome": "delivered",
          "runCount": 0,
          "successCount": 0,
          "failureCount": 0,
          "pausedReason": "sample",
          "deleteAfterRun": false,
          "archivedAt": 0,
          "metadata": {}
        }
      ],
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "labels": [
            "sample"
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "status": "queued",
          "agentId": "sample",
          "triggeredBy": {
            "id": "sample",
            "kind": "schedule",
            "label": "sample",
            "surfaceKind": "tui",
            "routeId": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "lastSeenAt": 0,
            "metadata": {}
          },
          "target": {
            "kind": "isolated",
            "sessionId": "sample",
            "routeId": "sample",
            "threadId": "sample",
            "channelId": "sample",
            "surfaceKind": "tui",
            "pinnedSessionId": "sample",
            "preserveThread": false,
            "createIfMissing": false
          },
          "execution": {
            "prompt": "sample",
            "template": "sample",
            "target": {
              "kind": "isolated",
              "sessionId": "sample",
              "routeId": "sample",
              "threadId": "sample",
              "channelId": "sample",
              "surfaceKind": "tui",
              "pinnedSessionId": "sample",
              "preserveThread": false,
              "createIfMissing": false
            },
            "modelProvider": "sample",
            "modelId": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "reasoningEffort": "none",
            "thinking": "sample",
            "wakeMode": "next-heartbeat",
            "timeoutMs": 0,
            "maxAttempts": 0,
            "toolAllowlist": [
              "sample"
            ],
            "allowUnsafeExternalContent": false,
            "externalContentSource": "gmail",
            "lightContext": false,
            "workingDirectory": "sample"
          },
          "scheduleKind": "at",
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "durationMs": 0,
          "forceRun": false,
          "dueRun": false,
          "attempt": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "route": {
            "id": "sample",
            "kind": "session",
            "surfaceKind": "tui",
            "surfaceId": "sample",
            "externalId": "sample",
            "sessionPolicy": "create-or-bind",
            "threadPolicy": "preserve",
            "deliveryGuarantee": "best-effort",
            "threadId": "sample",
            "channelId": "sample",
            "sessionId": "sample",
            "jobId": "sample",
            "runId": "sample",
            "title": "sample",
            "lastSeenAt": 0,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "continuationMode": "spawn",
          "executionIntent": {
            "mode": "spawn",
            "targetKind": "isolated"
          },
          "deliveryIds": [
            "sample"
          ],
          "deliveryAttempts": [
            {
              "id": "sample",
              "runId": "sample",
              "jobId": "sample",
              "target": {
                "kind": "none",
                "surfaceKind": "tui",
                "address": "sample",
                "routeId": "sample",
                "label": "sample"
              },
              "status": "pending",
              "startedAt": 0,
              "endedAt": 0,
              "error": "sample",
              "responseId": "sample"
            }
          ],
          "modelId": "sample",
          "providerId": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "result": "sample",
          "error": "sample",
          "cancelledReason": "sample",
          "metadata": {}
        }
      ],
      "defaultTimezone": "sample"
    }
  },
  "automation.schedules.pause": {
    "input": {
      "scheduleId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.schedules.preview": {
    "input": {
      "action": "add",
      "zone": "sample",
      "schedule": "sample",
      "prompt": "sample",
      "when": "sample",
      "at": "sample",
      "every": "sample",
      "cron": "sample",
      "tz": "sample",
      "stagger": "sample",
      "name": "sample",
      "target": "sample",
      "model": "sample",
      "provider": "sample",
      "deliver": "sample",
      "outside": "sample",
      "source": "sample",
      "reasoning": "sample",
      "thinking": "sample",
      "wake": "sample",
      "fallback": "sample",
      "tool": "sample",
      "template": "sample",
      "light": "sample",
      "paused": "sample",
      "task": "sample",
      "success": "sample"
    },
    "output": {
      "summary": "sample",
      "input": {}
    }
  },
  "automation.schedules.resume": {
    "input": {
      "scheduleId": "sample",
      "expectedMutationRevision": "sample"
    },
    "output": {
      "id": "sample",
      "enabled": false
    }
  },
  "automation.schedules.run": {
    "input": {
      "scheduleId": "sample"
    },
    "output": {
      "jobId": "sample",
      "runId": "sample",
      "agentId": "sample",
      "status": "sample"
    }
  },
  "batch.jobs.cancel": {
    "input": {
      "jobId": "sample"
    },
    "output": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.create": {
    "input": {
      "provider": "sample",
      "model": "sample",
      "request": {
        "messages": [
          {}
        ],
        "tools": [
          {}
        ],
        "systemPrompt": "sample",
        "maxTokens": 0,
        "reasoningEffort": "sample",
        "reasoningSummary": false
      },
      "executionMode": "sample",
      "source": {
        "kind": "daemon-api",
        "id": "sample"
      },
      "metadata": {},
      "flush": false
    },
    "output": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.get": {
    "input": {
      "jobId": "sample"
    },
    "output": {
      "job": {
        "id": "sample",
        "provider": "sample",
        "model": "sample",
        "status": "queued",
        "createdAt": 0,
        "updatedAt": 0,
        "request": {},
        "source": {
          "kind": "sample",
          "id": "sample"
        },
        "metadata": {},
        "attempts": 0,
        "providerBatchId": "sample",
        "providerBatchStatus": "sample",
        "submittedAt": 0,
        "completedAt": 0,
        "result": {},
        "error": {
          "message": "sample",
          "code": "sample"
        }
      }
    }
  },
  "batch.jobs.list": {
    "input": {
      "limit": 0
    },
    "output": {
      "jobs": [
        {
          "id": "sample",
          "provider": "sample",
          "model": "sample",
          "status": "queued",
          "createdAt": 0,
          "updatedAt": 0,
          "request": {},
          "source": {
            "kind": "sample",
            "id": "sample"
          },
          "metadata": {},
          "attempts": 0,
          "providerBatchId": "sample",
          "providerBatchStatus": "sample",
          "submittedAt": 0,
          "completedAt": 0,
          "result": {},
          "error": {
            "message": "sample",
            "code": "sample"
          }
        }
      ]
    }
  },
  "batch.providerBatches.cancel": {
    "input": {
      "providerBatchId": "sample"
    },
    "output": {
      "providerBatchId": "sample",
      "providerStatus": "queued",
      "jobs": [
        {
          "id": "sample",
          "provider": "sample",
          "model": "sample",
          "status": "queued",
          "createdAt": 0,
          "updatedAt": 0,
          "request": {},
          "source": {
            "kind": "sample",
            "id": "sample"
          },
          "metadata": {},
          "attempts": 0,
          "providerBatchId": "sample",
          "providerBatchStatus": "sample",
          "submittedAt": 0,
          "completedAt": 0,
          "result": {},
          "error": {
            "message": "sample",
            "code": "sample"
          }
        }
      ]
    }
  },
  "batch.run": {
    "input": {
      "force": false
    },
    "output": {
      "submittedProviderBatches": 0,
      "submittedJobs": 0,
      "polledProviderBatches": 0,
      "completedJobs": 0,
      "failedJobs": 0
    }
  },
  "batch.runtime.get": {
    "input": {},
    "output": {
      "mode": "off",
      "fallback": "live",
      "queueBackend": "local",
      "cloudflare": {
        "enabled": false,
        "freeTierMode": false,
        "accountId": "sample",
        "workerName": "sample",
        "workerBaseUrl": "sample",
        "daemonBaseUrl": "sample",
        "queueName": "sample",
        "deadLetterQueueName": "sample",
        "maxQueueOpsPerDay": 0
      },
      "limits": {
        "tickIntervalMs": 0,
        "maxDelayMs": 0,
        "maxJobsPerProviderBatch": 0,
        "maxQueuePayloadBytes": 0,
        "maxQueueMessagesPerDay": 0
      },
      "supportedProviders": [
        "sample"
      ]
    }
  },
  "browser.click": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "button": "sample",
      "clickCount": 0,
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "clicked": {},
      "urlBefore": "sample",
      "navigated": false,
      "next": "sample"
    }
  },
  "browser.extract": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "selector": "sample",
      "fields": [
        "sample"
      ],
      "all": false,
      "limit": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "matched": 0,
      "returned": 0,
      "note": "sample",
      "data": {
        "trust": "sample",
        "surface": "sample",
        "origin": "sample",
        "retrievedAt": "sample",
        "text": "sample",
        "truncated": false,
        "rule": "sample"
      }
    }
  },
  "browser.history.back": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "moved": false
    }
  },
  "browser.history.forward": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "moved": false
    }
  },
  "browser.navigate": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "waitUntil": "sample",
      "timeoutMs": 0,
      "profileName": "sample",
      "headless": false
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "httpStatus": 0,
      "setup": "sample",
      "next": "sample"
    }
  },
  "browser.press": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "key": "sample",
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "pressed": "sample",
      "on": {}
    }
  },
  "browser.provision": {
    "input": {
      "repair": false,
      "allowDownload": false
    },
    "output": {
      "provision": {}
    }
  },
  "browser.readText": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "maxChars": 0,
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "content": {
        "trust": "sample",
        "surface": "sample",
        "origin": "sample",
        "retrievedAt": "sample",
        "text": "sample",
        "truncated": false,
        "rule": "sample"
      },
      "truncated": false
    }
  },
  "browser.screenshot": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "fullPage": false,
      "path": "sample",
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "path": "sample",
      "bytes": 0,
      "next": "sample"
    }
  },
  "browser.scroll": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "direction": "sample",
      "amount": 0,
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "scrolledBy": 0,
      "scrolledTo": {},
      "scrollY": 0,
      "scrollHeight": 0
    }
  },
  "browser.select": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "values": [
        "sample"
      ],
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "selectedIn": {},
      "selected": [
        "sample"
      ]
    }
  },
  "browser.sessions.attach": {
    "input": {
      "cdpEndpoint": "sample"
    },
    "output": {
      "session": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ],
      "note": "sample"
    }
  },
  "browser.sessions.close": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "closed": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      }
    }
  },
  "browser.sessions.launch": {
    "input": {
      "profileName": "sample",
      "headless": false
    },
    "output": {
      "session": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "setup": "sample",
      "note": "sample"
    }
  },
  "browser.sessions.list": {
    "input": {},
    "output": {
      "sessions": [
        {
          "sessionId": "sample",
          "origin": "sample",
          "profileDirectory": "sample",
          "cdpEndpoint": "sample",
          "executablePath": "sample",
          "source": "sample",
          "headless": false,
          "startedAt": "sample",
          "pageCount": 0,
          "activePageId": "sample",
          "closableByAgent": false
        }
      ]
    }
  },
  "browser.sessions.release": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "released": {
        "sessionId": "sample",
        "origin": "sample",
        "profileDirectory": "sample",
        "cdpEndpoint": "sample",
        "executablePath": "sample",
        "source": "sample",
        "headless": false,
        "startedAt": "sample",
        "pageCount": 0,
        "activePageId": "sample",
        "closableByAgent": false
      },
      "note": "sample"
    }
  },
  "browser.snapshot": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "limit": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "title": "sample",
      "contentTrust": "sample",
      "origin": "sample",
      "rule": "sample",
      "snapshotId": "sample",
      "elementCount": 0,
      "truncated": false,
      "elements": [
        {
          "ref": "sample",
          "role": "sample",
          "name": "sample",
          "value": "sample",
          "disabled": false,
          "checked": false
        }
      ]
    }
  },
  "browser.status": {
    "input": {},
    "output": {
      "browserAvailable": false,
      "binarySource": "sample",
      "executablePath": "sample",
      "driverVersion": "sample",
      "browsersPath": "sample",
      "displayAvailable": false,
      "defaultMode": "sample",
      "sessions": [
        {
          "sessionId": "sample",
          "origin": "sample",
          "profileDirectory": "sample",
          "cdpEndpoint": "sample",
          "executablePath": "sample",
          "source": "sample",
          "headless": false,
          "startedAt": "sample",
          "pageCount": 0,
          "activePageId": "sample",
          "closableByAgent": false
        }
      ],
      "provisionSteps": [
        {}
      ],
      "problem": "sample",
      "fix": "sample"
    }
  },
  "browser.tabs.close": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "closedPageId": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.create": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "profileName": "sample",
      "headless": false,
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.list": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "pages": [
        {
          "pageId": "sample",
          "url": "sample",
          "title": "sample",
          "active": false
        }
      ]
    }
  },
  "browser.tabs.switch": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "activePageId": "sample"
    }
  },
  "browser.type": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "ref": "sample",
      "text": "sample",
      "submit": false,
      "replace": false,
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "typedInto": {},
      "submitted": false
    }
  },
  "browser.waitFor": {
    "input": {
      "sessionId": "sample",
      "pageId": "sample",
      "text": "sample",
      "url": "sample",
      "timeoutMs": 0
    },
    "output": {
      "sessionId": "sample",
      "pageId": "sample",
      "url": "sample",
      "waitedFor": {},
      "found": false
    }
  },
  "calendar.calendars.list": {
    "input": {},
    "output": {
      "calendars": [
        {
          "calendarId": "sample",
          "displayName": "sample"
        }
      ]
    }
  },
  "calendar.events.create": {
    "input": {
      "title": "sample",
      "start": "sample",
      "end": "sample",
      "description": "sample",
      "attendees": [
        "sample"
      ],
      "location": "sample",
      "calendarId": "sample",
      "confirm": false
    },
    "output": {
      "eventId": "sample",
      "uid": "sample",
      "createdAt": "sample"
    }
  },
  "calendar.events.delete": {
    "input": {
      "eventId": "sample",
      "calendarId": "sample",
      "confirm": false
    },
    "output": {
      "eventId": "sample",
      "deleted": false
    }
  },
  "calendar.events.get": {
    "input": {
      "eventId": "sample",
      "calendarId": "sample"
    },
    "output": {
      "id": "sample",
      "uid": "sample",
      "title": "sample",
      "start": "sample",
      "end": "sample",
      "allDay": false,
      "location": "sample",
      "description": "sample",
      "attendees": [
        "sample"
      ],
      "recurrence": "sample",
      "revision": "sample",
      "cancelled": false
    }
  },
  "calendar.events.list": {
    "input": {
      "calendarId": "sample",
      "from": "sample",
      "to": "sample",
      "limit": 0
    },
    "output": {
      "events": [
        {
          "id": "sample",
          "title": "sample",
          "start": "sample",
          "end": "sample",
          "allDay": false,
          "location": "sample",
          "description": "sample",
          "attendees": [
            "sample"
          ],
          "seriesId": "sample"
        }
      ],
      "more": false
    }
  },
  "calendar.events.update": {
    "input": {
      "eventId": "sample",
      "title": "sample",
      "start": "sample",
      "end": "sample",
      "description": "sample",
      "attendees": [
        "sample"
      ],
      "location": "sample",
      "calendarId": "sample",
      "expectedRevision": "sample",
      "confirm": false
    },
    "output": {
      "eventId": "sample",
      "updatedAt": "sample"
    }
  },
  "calendar.ics.export": {
    "input": {
      "calendarId": "sample",
      "from": "sample",
      "to": "sample",
      "limit": 0
    },
    "output": {
      "icsContent": "sample",
      "eventCount": 0,
      "more": false
    }
  },
  "calendar.ics.import": {
    "input": {
      "icsContent": "sample",
      "calendarId": "sample",
      "replace": false,
      "confirm": false
    },
    "output": {
      "imported": 0,
      "eventIds": [
        "sample"
      ],
      "errors": [
        "sample"
      ],
      "attendeesLeftOff": [
        {
          "eventId": "sample",
          "title": "sample",
          "attendees": [
            "sample"
          ],
          "next": "sample"
        }
      ]
    }
  },
  "capabilities.find": {
    "input": {
      "need": "sample"
    },
    "output": {
      "need": "sample",
      "group": "conversation",
      "groupChosenBy": "decision",
      "capabilities": [
        {
          "id": "sample",
          "does": "sample",
          "group": "conversation",
          "runsIn": "daemon",
          "repeat": "safe",
          "inputs": [
            {
              "name": "sample",
              "kind": "sample",
              "required": false,
              "about": "sample",
              "choices": [
                "sample"
              ],
              "default": "sample"
            }
          ],
          "risk": "sample"
        }
      ]
    }
  },
  "capabilities.list": {
    "input": {
      "ids": [
        "sample"
      ],
      "group": "conversation"
    },
    "output": {
      "capabilities": [
        {
          "id": "sample",
          "group": "conversation",
          "runsIn": "daemon",
          "repeat": "safe",
          "command": "sample",
          "commandTitle": "sample",
          "actionId": "sample",
          "word": "sample",
          "label": "sample",
          "sentence": "sample",
          "done": "sample",
          "risk": "sample",
          "riskDone": "sample",
          "touches": "sample",
          "lasts": "sample",
          "ownerOnly": {},
          "undoneBy": "sample",
          "button": "sample",
          "asksItself": false,
          "stepTitles": [
            "sample"
          ],
          "reveals": {
            "label": "sample",
            "note": "sample"
          },
          "inputs": [
            {}
          ]
        }
      ]
    }
  },
  "capabilities.run": {
    "input": {
      "id": "sample",
      "inputs": {},
      "workingDirectory": "sample",
      "program": "tui",
      "model": "sample",
      "sessionId": "sample",
      "everyProject": false,
      "delegatedFrom": "conversation",
      "otherParty": "sample"
    },
    "output": {
      "id": "sample",
      "ok": false,
      "text": "sample",
      "detail": "sample",
      "data": {},
      "risk": "sample",
      "repeat": "safe",
      "method": "sample",
      "reveal": {
        "label": "sample",
        "note": "sample",
        "value": "sample",
        "qr": "sample"
      }
    }
  },
  "places.counts": {
    "input": {
      "program": "tui",
      "workingDirectory": "sample"
    },
    "output": {
      "places": [
        {
          "place": "sample",
          "count": 0,
          "words": "sample",
          "tone": "waiting",
          "unread": [
            "sample"
          ]
        }
      ]
    }
  },
  "channels.accounts.action.default": {
    "input": {
      "surface": "sample",
      "action": "sample",
      "accountId": "sample",
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "accountId": "sample",
      "action": "sample",
      "result": {
        "surface": "sample",
        "accountId": "sample",
        "action": "sample",
        "ok": false,
        "state": "sample",
        "authState": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "message": "sample",
        "login": {
          "kind": "sample",
          "url": "sample",
          "qr": "sample",
          "expiresAt": 0,
          "instructions": "sample"
        },
        "metadata": {},
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "channels.accounts.action.named": {
    "input": {
      "surface": "sample",
      "action": "sample",
      "accountId": "sample",
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "accountId": "sample",
      "action": "sample",
      "result": {
        "surface": "sample",
        "accountId": "sample",
        "action": "sample",
        "ok": false,
        "state": "sample",
        "authState": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "message": "sample",
        "login": {
          "kind": "sample",
          "url": "sample",
          "qr": "sample",
          "expiresAt": 0,
          "instructions": "sample"
        },
        "metadata": {},
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "channels.accounts.get": {
    "input": {
      "surface": "sample",
      "accountId": "sample"
    },
    "output": {
      "id": "sample",
      "surface": "sample",
      "label": "sample",
      "enabled": false,
      "configured": false,
      "linked": false,
      "state": "sample",
      "authState": "sample",
      "accountId": "sample",
      "workspaceId": "sample",
      "secrets": [
        {
          "field": "sample",
          "label": "sample",
          "configured": false,
          "resolved": false,
          "source": "sample"
        }
      ],
      "actions": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "available": false
        }
      ],
      "metadata": {}
    }
  },
  "channels.accounts.list": {
    "input": {},
    "output": {
      "accounts": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "channels.accounts.surface.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "accounts": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "channels.actions.invoke": {
    "input": {
      "surface": "sample",
      "actionId": "sample",
      "accountId": "sample",
      "metadata": {}
    },
    "output": {
      "actionId": "sample",
      "surface": "sample",
      "result": {}
    }
  },
  "channels.actions.list": {
    "input": {},
    "output": {
      "actions": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.actions.surface.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "actions": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.agent_tools.list": {
    "input": {},
    "output": {
      "tools": [
        {
          "name": "sample",
          "description": "sample",
          "parameters": {},
          "sideEffects": [
            "sample"
          ],
          "concurrency": "sample",
          "supportsProgress": false,
          "supportsStreamingOutput": false
        }
      ]
    }
  },
  "channels.agent_tools.surface.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "tools": [
        {
          "name": "sample",
          "description": "sample",
          "parameters": {},
          "sideEffects": [
            "sample"
          ],
          "concurrency": "sample",
          "supportsProgress": false,
          "supportsStreamingOutput": false
        }
      ]
    }
  },
  "channels.allowlist.edit": {
    "input": {
      "surface": "sample",
      "add": [
        "sample"
      ],
      "remove": [
        "sample"
      ],
      "groupId": "sample",
      "channelId": "sample",
      "workspaceId": "sample",
      "kind": "sample",
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "updatedPolicy": {
        "surface": "sample",
        "enabled": false,
        "requireMention": false,
        "allowDirectMessages": false,
        "allowGroupMessages": false,
        "allowThreadMessages": false,
        "dmPolicy": "sample",
        "groupPolicy": "sample",
        "allowTextCommandsWithoutMention": false,
        "allowlistUserIds": [
          "sample"
        ],
        "allowlistChannelIds": [
          "sample"
        ],
        "allowlistGroupIds": [
          "sample"
        ],
        "allowedCommands": [
          "sample"
        ],
        "groupPolicies": [
          {
            "id": "sample",
            "label": "sample",
            "groupId": "sample",
            "channelId": "sample",
            "workspaceId": "sample",
            "requireMention": false,
            "allowGroupMessages": false,
            "allowThreadMessages": false,
            "allowTextCommandsWithoutMention": false,
            "allowlistUserIds": [
              "sample"
            ],
            "allowlistChannelIds": [
              "sample"
            ],
            "allowlistGroupIds": [
              "sample"
            ],
            "allowedCommands": [
              "sample"
            ],
            "metadata": {}
          }
        ],
        "open": false,
        "project": "sample",
        "updatedAt": 0,
        "metadata": {}
      },
      "resolution": {
        "surface": "sample",
        "resolved": [
          {
            "kind": "sample",
            "input": "sample",
            "id": "sample",
            "label": "sample",
            "metadata": {}
          }
        ],
        "unresolved": [
          "sample"
        ],
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "channels.allowlist.resolve": {
    "input": {
      "surface": "sample",
      "add": [
        "sample"
      ],
      "remove": [
        "sample"
      ],
      "groupId": "sample",
      "channelId": "sample",
      "workspaceId": "sample",
      "kind": "sample",
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "resolved": [
        {
          "kind": "sample",
          "input": "sample",
          "id": "sample",
          "label": "sample",
          "metadata": {}
        }
      ],
      "unresolved": [
        "sample"
      ],
      "metadata": {}
    }
  },
  "channels.authorize": {
    "input": {
      "surface": "sample",
      "actionId": "sample",
      "actorId": "sample",
      "accountId": "sample",
      "target": "sample",
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "result": {
        "allowed": false,
        "reason": "sample",
        "account": {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "enabled": false,
          "configured": false,
          "linked": false,
          "state": "sample",
          "authState": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "secrets": [
            {
              "field": "sample",
              "label": "sample",
              "configured": false,
              "resolved": false,
              "source": "sample"
            }
          ],
          "actions": [
            {
              "id": "sample",
              "label": "sample",
              "kind": "sample",
              "available": false
            }
          ],
          "metadata": {}
        },
        "actionAvailable": false,
        "metadata": {}
      }
    }
  },
  "channels.capabilities.list": {
    "input": {},
    "output": {
      "capabilities": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "scope": "sample",
          "supported": false,
          "detail": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.capabilities.surface.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "capabilities": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "scope": "sample",
          "supported": false,
          "detail": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.directory.query": {
    "input": {
      "surface": "sample",
      "q": "sample",
      "scope": "sample",
      "groupId": "sample",
      "limit": 0,
      "live": false
    },
    "output": {
      "entries": [
        {
          "id": "sample",
          "surface": "sample",
          "kind": "sample",
          "label": "sample",
          "handle": "sample",
          "accountId": "sample",
          "workspaceId": "sample",
          "groupId": "sample",
          "threadId": "sample",
          "parentId": "sample",
          "memberCount": 0,
          "memberIds": [
            "sample"
          ],
          "aliases": [
            "sample"
          ],
          "isSelf": false,
          "isDirect": false,
          "isGroupConversation": false,
          "searchText": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.doctor.get": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "surface": "sample",
      "accountId": "sample",
      "state": "sample",
      "runtime": {
        "observable": false,
        "running": false,
        "reason": "sample",
        "lastError": "sample",
        "observedAt": 0
      },
      "summary": "sample",
      "checkedAt": 0,
      "checks": [
        {
          "id": "sample",
          "label": "sample",
          "status": "sample",
          "detail": "sample",
          "repairActionId": "sample",
          "metadata": {}
        }
      ],
      "repairActions": [
        {
          "id": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ],
      "metadata": {}
    }
  },
  "channels.drafts.delete": {
    "input": {
      "draftId": "sample"
    },
    "output": {
      "deleted": false,
      "draftId": "sample"
    }
  },
  "channels.drafts.get": {
    "input": {
      "draftId": "sample"
    },
    "output": {
      "wireReference": "sample",
      "version": 0,
      "id": "sample",
      "createdAt": "sample",
      "updatedAt": "sample",
      "status": "sample",
      "title": "sample",
      "message": "sample",
      "channel": "sample",
      "route": "sample",
      "webhook": "sample",
      "link": "sample",
      "tags": [
        "sample"
      ],
      "sentResponseId": "sample",
      "sendError": "sample",
      "notFound": false
    }
  },
  "channels.drafts.list": {
    "input": {
      "status": "sample",
      "limit": 0
    },
    "output": {
      "drafts": [
        {
          "wireReference": "sample",
          "version": 0,
          "id": "sample",
          "createdAt": "sample",
          "updatedAt": "sample",
          "status": "sample",
          "title": "sample",
          "message": "sample",
          "channel": "sample",
          "route": "sample",
          "webhook": "sample",
          "link": "sample",
          "tags": [
            "sample"
          ],
          "sentResponseId": "sample",
          "sendError": "sample"
        }
      ],
      "total": 0
    }
  },
  "channels.drafts.save": {
    "input": {
      "wireReference": "sample",
      "version": 0,
      "id": "sample",
      "createdAt": "sample",
      "updatedAt": "sample",
      "status": "sample",
      "title": "sample",
      "message": "sample",
      "channel": "sample",
      "route": "sample",
      "webhook": "sample",
      "link": "sample",
      "tags": [
        "sample"
      ],
      "sentResponseId": "sample",
      "sendError": "sample"
    },
    "output": {
      "draft": {
        "wireReference": "sample",
        "version": 0,
        "id": "sample",
        "createdAt": "sample",
        "updatedAt": "sample",
        "status": "sample",
        "title": "sample",
        "message": "sample",
        "channel": "sample",
        "route": "sample",
        "webhook": "sample",
        "link": "sample",
        "tags": [
          "sample"
        ],
        "sentResponseId": "sample",
        "sendError": "sample"
      },
      "created": false
    }
  },
  "channels.inbox.applyLabels": {
    "input": {
      "itemIds": [
        "sample"
      ],
      "labels": [
        "sample"
      ]
    },
    "output": {
      "results": [
        {
          "itemId": "sample",
          "state": "sample",
          "applied": [
            "sample"
          ],
          "effects": [
            {
              "tag": "sample",
              "action": "sample",
              "outcome": "sample",
              "reason": "sample"
            }
          ],
          "reason": "sample",
          "changedDuringWrite": false
        }
      ],
      "applied": 0,
      "refused": 0,
      "failed": 0
    }
  },
  "channels.inbox.list": {
    "input": {
      "provider": "sample",
      "limit": 0,
      "since": 0,
      "cursor": "sample",
      "uids": [
        0
      ]
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "provider": "sample",
          "kind": "sample",
          "from": "sample",
          "fromAddress": "sample",
          "subject": "sample",
          "bodyPreview": "sample",
          "receivedAt": 0,
          "unread": false,
          "routeId": "sample",
          "threadId": "sample",
          "attachmentCount": 0,
          "triageScore": 0,
          "triageLabel": "sample",
          "triageTags": [
            "sample"
          ],
          "screening": "screened",
          "screeningReason": "sample"
        }
      ],
      "total": 0,
      "truncated": false,
      "hasMore": false,
      "cursor": "sample",
      "nextCursor": "sample",
      "providers": [
        {
          "provider": "sample",
          "state": "sample",
          "itemCount": 0,
          "storedCount": 0,
          "configured": false,
          "lastSyncAt": 0,
          "syncing": false,
          "error": "sample",
          "mailboxHistory": {
            "source": "sample",
            "kind": "sample",
            "skippedOlderMessages": 0,
            "uidValidity": 0,
            "lowerBoundUid": 0,
            "pendingMessages": 0
          },
          "mailboxProgress": {
            "uidValidity": 0,
            "pendingMessages": 0
          },
          "mailboxScope": "sample",
          "skippedMessages": [
            {
              "uid": 0,
              "messageId": "sample",
              "reason": "sample"
            }
          ],
          "triage": {
            "state": "sample",
            "reason": "sample",
            "next": [
              "sample"
            ]
          }
        }
      ],
      "partial": false
    }
  },
  "channels.inbox.triage": {
    "input": {
      "provider": "sample",
      "limit": 0,
      "cursor": "sample",
      "dryRun": false
    },
    "output": {
      "receipts": [
        {
          "id": "sample",
          "status": "sample",
          "label": "sample",
          "score": 0,
          "tags": [
            "sample"
          ],
          "reason": "sample",
          "battery": "sample",
          "batteryVersion": 0
        }
      ],
      "total": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "channels.lifecycle.get": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "surface": "sample",
      "accountId": "sample",
      "currentVersion": 0,
      "targetVersion": 0,
      "metadata": {}
    }
  },
  "channels.policies.audit": {
    "input": {
      "limit": 0
    },
    "output": {
      "audit": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "allowed": false,
          "reason": "sample",
          "userId": "sample",
          "channelId": "sample",
          "groupId": "sample",
          "threadId": "sample",
          "conversationKind": "sample",
          "matchedGroupPolicyId": "sample",
          "text": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "channels.policies.list": {
    "input": {},
    "output": {
      "policies": [
        {
          "surface": "sample",
          "enabled": false,
          "requireMention": false,
          "allowDirectMessages": false,
          "allowGroupMessages": false,
          "allowThreadMessages": false,
          "dmPolicy": "sample",
          "groupPolicy": "sample",
          "allowTextCommandsWithoutMention": false,
          "allowlistUserIds": [
            "sample"
          ],
          "allowlistChannelIds": [
            "sample"
          ],
          "allowlistGroupIds": [
            "sample"
          ],
          "allowedCommands": [
            "sample"
          ],
          "groupPolicies": [
            {
              "id": "sample",
              "label": "sample",
              "groupId": "sample",
              "channelId": "sample",
              "workspaceId": "sample",
              "requireMention": false,
              "allowGroupMessages": false,
              "allowThreadMessages": false,
              "allowTextCommandsWithoutMention": false,
              "allowlistUserIds": [
                "sample"
              ],
              "allowlistChannelIds": [
                "sample"
              ],
              "allowlistGroupIds": [
                "sample"
              ],
              "allowedCommands": [
                "sample"
              ],
              "metadata": {}
            }
          ],
          "open": false,
          "project": "sample",
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "channels.policies.update": {
    "input": {
      "surface": "sample",
      "enabled": false,
      "open": false,
      "requireMention": false,
      "allowDirectMessages": false,
      "allowGroupMessages": false,
      "allowThreadMessages": false,
      "dmPolicy": "sample",
      "groupPolicy": "sample",
      "allowTextCommandsWithoutMention": false,
      "project": "sample",
      "allowlistUserIds": [
        "sample"
      ],
      "allowlistChannelIds": [
        "sample"
      ],
      "allowlistGroupIds": [
        "sample"
      ],
      "allowedCommands": [
        "sample"
      ],
      "groupPolicies": [
        {
          "id": "sample",
          "label": "sample",
          "groupId": "sample",
          "channelId": "sample",
          "workspaceId": "sample",
          "requireMention": false,
          "allowGroupMessages": false,
          "allowThreadMessages": false,
          "allowTextCommandsWithoutMention": false,
          "allowlistUserIds": [
            "sample"
          ],
          "allowlistChannelIds": [
            "sample"
          ],
          "allowlistGroupIds": [
            "sample"
          ],
          "allowedCommands": [
            "sample"
          ],
          "metadata": {}
        }
      ],
      "metadata": {}
    },
    "output": {
      "surface": "sample",
      "enabled": false,
      "requireMention": false,
      "allowDirectMessages": false,
      "allowGroupMessages": false,
      "allowThreadMessages": false,
      "dmPolicy": "sample",
      "groupPolicy": "sample",
      "allowTextCommandsWithoutMention": false,
      "allowlistUserIds": [
        "sample"
      ],
      "allowlistChannelIds": [
        "sample"
      ],
      "allowlistGroupIds": [
        "sample"
      ],
      "allowedCommands": [
        "sample"
      ],
      "groupPolicies": [
        {
          "id": "sample",
          "label": "sample",
          "groupId": "sample",
          "channelId": "sample",
          "workspaceId": "sample",
          "requireMention": false,
          "allowGroupMessages": false,
          "allowThreadMessages": false,
          "allowTextCommandsWithoutMention": false,
          "allowlistUserIds": [
            "sample"
          ],
          "allowlistChannelIds": [
            "sample"
          ],
          "allowlistGroupIds": [
            "sample"
          ],
          "allowedCommands": [
            "sample"
          ],
          "metadata": {}
        }
      ],
      "open": false,
      "project": "sample",
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "channels.profiles.delete": {
    "input": {
      "surfaceKind": "sample",
      "channelId": "sample"
    },
    "output": {
      "surfaceKind": "sample",
      "channelId": "sample",
      "deleted": false
    }
  },
  "channels.profiles.get": {
    "input": {
      "surfaceKind": "sample",
      "channelId": "sample"
    },
    "output": {
      "binding": {
        "id": "sample",
        "surfaceKind": "sample",
        "channelId": "sample",
        "model": "sample",
        "provider": "sample",
        "permissionMode": "ask-me",
        "updatedAt": 0,
        "metadata": {},
        "invalid": {
          "field": "permissionMode",
          "value": "sample",
          "reason": "sample"
        }
      },
      "effective": {
        "profile": {
          "model": "sample",
          "provider": "sample",
          "permissionMode": "ask-me"
        },
        "sources": {
          "model": "sample",
          "provider": "sample",
          "permissionMode": "sample"
        }
      }
    }
  },
  "channels.profiles.list": {
    "input": {},
    "output": {
      "bindings": [
        {
          "id": "sample",
          "surfaceKind": "sample",
          "channelId": "sample",
          "model": "sample",
          "provider": "sample",
          "permissionMode": "ask-me",
          "updatedAt": 0,
          "metadata": {},
          "invalid": {
            "field": "permissionMode",
            "value": "sample",
            "reason": "sample"
          }
        }
      ]
    }
  },
  "channels.profiles.set": {
    "input": {
      "surfaceKind": "sample",
      "channelId": "sample",
      "model": "sample",
      "provider": "sample",
      "permissionMode": "ask-me",
      "metadata": {}
    },
    "output": {
      "binding": {
        "id": "sample",
        "surfaceKind": "sample",
        "channelId": "sample",
        "model": "sample",
        "provider": "sample",
        "permissionMode": "ask-me",
        "updatedAt": 0,
        "metadata": {},
        "invalid": {
          "field": "permissionMode",
          "value": "sample",
          "reason": "sample"
        }
      }
    }
  },
  "channels.repairs.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "actions": [
        {
          "id": "sample",
          "label": "sample",
          "description": "sample",
          "dangerous": false,
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.routing.assign": {
    "input": {
      "channelId": "sample",
      "surfaceKind": "sample",
      "routeId": "sample",
      "profileId": "sample",
      "label": "sample"
    },
    "output": {
      "assignmentId": "sample",
      "channelId": "sample",
      "surfaceKind": "sample",
      "routeId": "sample",
      "profileId": "sample",
      "label": "sample",
      "createdAt": "sample",
      "updatedAt": "sample"
    }
  },
  "channels.routing.delete": {
    "input": {
      "assignmentId": "sample"
    },
    "output": {
      "deleted": false,
      "assignmentId": "sample"
    }
  },
  "channels.routing.list": {
    "input": {
      "profileId": "sample",
      "surfaceKind": "sample",
      "limit": 0
    },
    "output": {
      "routes": [
        {
          "id": "sample",
          "createdAt": "sample",
          "updatedAt": "sample",
          "surfaceKind": "sample",
          "routeId": "sample",
          "profileId": "sample",
          "label": "sample"
        }
      ],
      "total": 0
    }
  },
  "channels.setup.get": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "surface": "sample",
      "version": 0,
      "label": "sample",
      "setupMode": "sample",
      "description": "sample",
      "fields": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "required": false,
          "detail": "sample",
          "placeholder": "sample",
          "configKey": "sample",
          "secretTargetId": "sample",
          "defaultValue": "sample",
          "options": [
            {
              "value": "sample",
              "label": "sample"
            }
          ],
          "metadata": {}
        }
      ],
      "secretTargets": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "required": false,
          "supports": [
            "sample"
          ],
          "serviceName": "sample",
          "serviceField": "sample",
          "envKeys": [
            "sample"
          ],
          "configKeys": [
            "sample"
          ],
          "detail": "sample",
          "metadata": {}
        }
      ],
      "externalSteps": [
        "sample"
      ],
      "metadata": {}
    }
  },
  "channels.status": {
    "input": {},
    "output": {
      "channels": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "state": "sample",
          "enabled": false,
          "configured": false,
          "credentialResolves": false,
          "runtime": {
            "observable": false,
            "running": false,
            "reason": "sample",
            "lastError": "sample",
            "observedAt": 0
          },
          "accountId": "sample",
          "metadata": {}
        }
      ],
      "health": [
        {}
      ]
    }
  },
  "channels.targets.resolve": {
    "input": {
      "target": "sample"
    },
    "output": {
      "surface": "sample",
      "target": {
        "surface": "sample",
        "input": "sample",
        "normalized": "sample",
        "kind": "sample",
        "to": "sample",
        "display": "sample",
        "accountId": "sample",
        "workspaceId": "sample",
        "channelId": "sample",
        "groupId": "sample",
        "threadId": "sample",
        "parentId": "sample",
        "sessionId": "sample",
        "sessionTarget": "sample",
        "bindingId": "sample",
        "directoryEntryId": "sample",
        "source": "sample",
        "metadata": {}
      }
    }
  },
  "channels.test.send": {
    "input": {
      "surface": "sample",
      "address": "sample",
      "body": "sample"
    },
    "output": {
      "surface": "sample",
      "delivered": false,
      "responseId": "sample",
      "address": "sample",
      "error": "sample"
    }
  },
  "channels.tools.invoke": {
    "input": {
      "surface": "sample",
      "toolId": "sample",
      "accountId": "sample",
      "metadata": {}
    },
    "output": {
      "toolId": "sample",
      "surface": "sample",
      "result": {}
    }
  },
  "channels.tools.list": {
    "input": {},
    "output": {
      "tools": [
        {
          "id": "sample",
          "surface": "sample",
          "name": "sample",
          "description": "sample",
          "actionIds": [
            "sample"
          ],
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "channels.tools.surface.list": {
    "input": {
      "surface": "sample"
    },
    "output": {
      "tools": [
        {
          "id": "sample",
          "surface": "sample",
          "name": "sample",
          "description": "sample",
          "actionIds": [
            "sample"
          ],
          "inputSchema": {},
          "metadata": {}
        }
      ]
    }
  },
  "homeassistant.conversation.cancel": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample"
    },
    "output": {
      "ok": false,
      "sessionId": "sample",
      "status": "sample"
    }
  },
  "homeassistant.conversation.health": {
    "input": {},
    "output": {}
  },
  "homeassistant.conversation.stream": {
    "input": {
      "message": "sample",
      "conversationId": "sample",
      "messageId": "sample",
      "threadId": "sample",
      "surfaceId": "sample",
      "providerId": "sample",
      "modelId": "sample"
    },
    "output": {}
  },
  "homeassistant.conversation.submit": {
    "input": {
      "message": "sample",
      "conversationId": "sample",
      "messageId": "sample",
      "threadId": "sample",
      "surfaceId": "sample",
      "providerId": "sample",
      "modelId": "sample",
      "wait": false,
      "timeoutMs": 0
    },
    "output": {
      "ok": false,
      "status": "sample",
      "messageId": "sample",
      "conversationId": "sample",
      "sessionId": "sample",
      "error": "sample"
    }
  },
  "checkin.config.get": {
    "input": {},
    "output": {
      "config": {
        "enabled": false,
        "cadence": "sample",
        "deliveryChannel": "sample",
        "quietHours": "sample"
      },
      "schedule": {
        "state": "scheduled",
        "reason": "sample"
      }
    }
  },
  "checkin.config.set": {
    "input": {
      "enabled": false,
      "cadence": "sample",
      "deliveryChannel": "sample",
      "quietHours": "sample"
    },
    "output": {
      "config": {
        "enabled": false,
        "cadence": "sample",
        "deliveryChannel": "sample",
        "quietHours": "sample"
      },
      "schedule": {
        "state": "scheduled",
        "reason": "sample"
      }
    }
  },
  "checkin.receipts.list": {
    "input": {
      "limit": 0
    },
    "output": {
      "receipts": [
        {
          "id": "sample",
          "ranAt": 0,
          "trigger": "scheduled",
          "outcome": "delivered",
          "briefingSummary": "sample",
          "decisionReason": "sample",
          "judgment": {
            "decisionId": "sample",
            "model": "sample",
            "reading": {
              "kind": "yes-no",
              "probability": 0,
              "verdict": "yes",
              "outcome": "act"
            },
            "note": {
              "decisionId": "sample",
              "fidelity": "supported",
              "reading": {
                "kind": "choice",
                "choice": "sample",
                "confidence": 0,
                "probabilities": {},
                "outcome": "act"
              }
            }
          },
          "deliveredMessage": "sample",
          "deliveryChannel": "sample",
          "deliveryId": "sample",
          "partsSent": 0,
          "partsTotal": 0,
          "error": "sample"
        }
      ]
    }
  },
  "checkin.run": {
    "input": {},
    "output": {
      "outcome": "delivered",
      "summary": "sample",
      "deliveryId": "sample",
      "error": "sample"
    }
  },
  "checkpoints.create": {
    "input": {
      "kind": "turn",
      "label": "sample",
      "retentionClass": "short",
      "turnId": "sample",
      "agentId": "sample",
      "sessionId": "sample",
      "paths": [
        "sample"
      ]
    },
    "output": {
      "checkpoint": {
        "id": "sample",
        "kind": "turn",
        "label": "sample",
        "createdAt": 0,
        "parentId": "sample",
        "turnId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "retentionClass": "short",
        "commit": "sample",
        "sizeBytes": 0
      },
      "noop": false
    }
  },
  "checkpoints.diff": {
    "input": {
      "a": "sample",
      "b": "sample"
    },
    "output": {
      "diff": {
        "from": "sample",
        "to": "sample",
        "files": [
          "sample"
        ],
        "nativeRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "unifiedDiff": "sample",
        "stat": "sample"
      }
    }
  },
  "checkpoints.list": {
    "input": {
      "kind": "turn",
      "sessionId": "sample",
      "since": 0,
      "limit": 0
    },
    "output": {
      "checkpoints": [
        {
          "id": "sample",
          "kind": "turn",
          "label": "sample",
          "createdAt": 0,
          "parentId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "retentionClass": "short",
          "commit": "sample",
          "sizeBytes": 0
        }
      ],
      "retentionFailure": {
        "error": "sample",
        "at": 0
      },
      "historyTrimmed": {
        "count": 0,
        "reason": "sample",
        "at": 0
      }
    }
  },
  "checkpoints.restore": {
    "input": {
      "id": "sample",
      "paths": [
        "sample"
      ],
      "safetyCheckpoint": false,
      "confirm": false,
      "confirmToken": "sample",
      "takeBack": [
        "sample"
      ],
      "sessionId": "sample"
    },
    "output": {
      "result": {
        "checkpointId": "sample",
        "safetyCheckpointId": "sample",
        "restoredFiles": [
          "sample"
        ],
        "removedFiles": [
          "sample"
        ],
        "failedPaths": [
          {
            "path": "sample",
            "reason": "sample"
          }
        ]
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "previewMethod": "sample",
        "options": [
          "sample"
        ],
        "otherSessions": [
          {
            "sessionId": "sample",
            "agentIds": [
              "sample"
            ],
            "files": [
              "sample"
            ]
          }
        ]
      }
    }
  },
  "checkpoints.restorePreview": {
    "input": {
      "id": "sample",
      "sessionId": "sample"
    },
    "output": {
      "token": "sample",
      "expiresAt": 0,
      "preview": {
        "checkpointId": "sample",
        "label": "sample",
        "affectedPathCount": 0,
        "affectedPathSample": [
          "sample"
        ],
        "stat": "sample",
        "otherSessions": [
          {
            "sessionId": "sample",
            "agentIds": [
              "sample"
            ],
            "files": [
              "sample"
            ]
          }
        ],
        "takesBack": "sample"
      }
    }
  },
  "checkpoints.revertHunk": {
    "input": {
      "path": "sample",
      "hunk": "sample",
      "sessionId": "sample",
      "confirm": false,
      "confirmToken": "sample"
    },
    "output": {
      "receipt": {
        "reverted": false,
        "path": "sample",
        "hunkHeader": "sample",
        "addedLinesRemoved": 0,
        "removedLinesRestored": 0,
        "safetyCheckpointId": "sample",
        "undo": {
          "restoreCheckpointId": "sample"
        },
        "workspaceRoot": "sample"
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "previewMethod": "sample",
        "options": [
          "sample"
        ]
      }
    }
  },
  "checkpoints.revertHunkPreview": {
    "input": {
      "path": "sample",
      "hunk": "sample",
      "sessionId": "sample"
    },
    "output": {
      "path": "sample",
      "applies": false,
      "conflict": "sample",
      "hunkHeader": "sample",
      "addedLinesRemoved": 0,
      "removedLinesRestored": 0,
      "matchedAtLine": 0,
      "token": "sample",
      "expiresAt": 0
    }
  },
  "ci.status": {
    "input": {
      "repo": "sample",
      "ref": "sample",
      "prNumber": 0
    },
    "output": {
      "report": {
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "overall": "passed",
        "jobs": [
          {
            "headSha": "sample",
            "runId": "sample",
            "jobId": "sample",
            "name": "sample",
            "status": "queued",
            "conclusion": "sample",
            "continueOnError": false,
            "url": "sample"
          }
        ],
        "violations": [
          "sample"
        ],
        "checkedAt": 0
      }
    }
  },
  "ci.watches.create": {
    "input": {
      "repo": "sample",
      "ref": "sample",
      "prNumber": 0,
      "workingDirectory": "sample",
      "deliveryChannel": "sample",
      "triggerFixSession": false
    },
    "output": {
      "watch": {
        "id": "sample",
        "continuationId": "sample",
        "project": "sample",
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "deliveryChannel": "sample",
        "triggerFixSession": false,
        "lastOverall": "passed",
        "createdAt": 0,
        "updatedAt": 0,
        "expiresAt": 0,
        "repair": {
          "failureKey": "sample",
          "outcome": "started",
          "at": 0,
          "attempts": 0,
          "retryAt": 0,
          "reason": "sample"
        }
      }
    }
  },
  "ci.watches.delete": {
    "input": {
      "watchId": "sample"
    },
    "output": {
      "watchId": "sample",
      "deleted": false
    }
  },
  "ci.watches.list": {
    "input": {},
    "output": {
      "watches": [
        {
          "id": "sample",
          "continuationId": "sample",
          "project": "sample",
          "repo": "sample",
          "ref": "sample",
          "prNumber": 0,
          "deliveryChannel": "sample",
          "triggerFixSession": false,
          "lastOverall": "passed",
          "createdAt": 0,
          "updatedAt": 0,
          "expiresAt": 0,
          "repair": {
            "failureKey": "sample",
            "outcome": "started",
            "at": 0,
            "attempts": 0,
            "retryAt": 0,
            "reason": "sample"
          }
        }
      ]
    }
  },
  "ci.watches.run": {
    "input": {
      "watchId": "sample"
    },
    "output": {
      "report": {
        "repo": "sample",
        "ref": "sample",
        "prNumber": 0,
        "overall": "passed",
        "jobs": [
          {
            "headSha": "sample",
            "runId": "sample",
            "jobId": "sample",
            "name": "sample",
            "status": "queued",
            "conclusion": "sample",
            "continueOnError": false,
            "url": "sample"
          }
        ],
        "violations": [
          "sample"
        ],
        "checkedAt": 0
      },
      "notified": false,
      "notificationId": "sample",
      "fixSessionTriggered": false,
      "fixSessionId": "sample",
      "fixSessionError": "sample",
      "retired": false,
      "endedReason": "sample"
    }
  },
  "cloudflare.credentials.verify": {
    "input": {
      "accountId": "sample",
      "apiToken": "sample",
      "apiTokenRef": "sample"
    },
    "output": {
      "ok": false,
      "account": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "tokenSource": "sample"
    }
  },
  "cloudflare.disable": {
    "input": {
      "accountId": "sample",
      "apiToken": "sample",
      "apiTokenRef": "sample",
      "bootstrapToken": "sample",
      "workerName": "sample",
      "disableWorkerSubdomain": false,
      "disableCron": false,
      "persistConfig": false
    },
    "output": {
      "ok": false,
      "steps": [
        {
          "name": "sample",
          "status": "ok",
          "message": "sample",
          "resourceId": "sample"
        }
      ],
      "remote": "disabled"
    }
  },
  "cloudflare.provision": {
    "input": {
      "accountId": "sample",
      "apiToken": "sample",
      "apiTokenRef": "sample",
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "batchMode": "off",
      "workerName": "sample",
      "workerSubdomain": "sample",
      "workerHostname": "sample",
      "workerBaseUrl": "sample",
      "daemonBaseUrl": "sample",
      "daemonHostname": "sample",
      "zoneId": "sample",
      "zoneName": "sample",
      "queueName": "sample",
      "deadLetterQueueName": "sample",
      "tunnelName": "sample",
      "tunnelId": "sample",
      "tunnelServiceUrl": "sample",
      "tunnelTokenRef": "sample",
      "accessAppId": "sample",
      "accessServiceTokenId": "sample",
      "accessServiceTokenRef": "sample",
      "kvNamespaceName": "sample",
      "kvNamespaceId": "sample",
      "durableObjectNamespaceName": "sample",
      "r2BucketName": "sample",
      "secretsStoreName": "sample",
      "secretsStoreId": "sample",
      "workerCron": "sample",
      "operatorToken": "sample",
      "operatorTokenRef": "sample",
      "workerClientToken": "sample",
      "workerClientTokenRef": "sample",
      "storeApiToken": false,
      "storeOperatorToken": false,
      "storeWorkerClientToken": false,
      "returnGeneratedSecrets": false,
      "enableWorkersDev": false,
      "queueJobPayloads": false,
      "verify": false,
      "persistConfig": false
    },
    "output": {
      "ok": false,
      "dryRun": false,
      "steps": [
        {
          "name": "sample",
          "status": "ok",
          "message": "sample",
          "resourceId": "sample"
        }
      ],
      "account": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "worker": {},
      "queues": {},
      "tunnel": {},
      "access": {},
      "dns": {},
      "kv": {},
      "durableObjects": {},
      "r2": {},
      "secretsStore": {},
      "verification": {
        "ok": false,
        "workerHealth": {
          "ok": false,
          "status": 0,
          "error": "sample"
        },
        "daemonBatchProxy": {
          "ok": false,
          "status": 0,
          "error": "sample"
        }
      },
      "generatedSecrets": {},
      "warnings": [
        "sample"
      ]
    }
  },
  "cloudflare.resources.list": {
    "input": {
      "accountId": "sample",
      "apiToken": "sample",
      "apiTokenRef": "sample",
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "zoneId": "sample",
      "zoneName": "sample",
      "includeResources": false
    },
    "output": {
      "ok": false,
      "tokenSource": "sample",
      "accounts": [
        {
          "id": "sample",
          "name": "sample",
          "type": "sample"
        }
      ],
      "selectedAccount": {
        "id": "sample",
        "name": "sample",
        "type": "sample"
      },
      "zones": [
        {}
      ],
      "selectedZone": {},
      "workerSubdomain": "sample",
      "queues": [
        {}
      ],
      "kvNamespaces": [
        {}
      ],
      "durableObjectNamespaces": [
        {}
      ],
      "r2Buckets": [
        {}
      ],
      "secretsStores": [
        {}
      ],
      "tunnels": [
        {}
      ],
      "accessApplications": [
        {}
      ],
      "warnings": [
        "sample"
      ]
    }
  },
  "cloudflare.status": {
    "input": {},
    "output": {
      "enabled": false,
      "ready": false,
      "configured": {},
      "config": {},
      "warnings": [
        "sample"
      ],
      "tunnelConnector": {
        "state": "not-configured",
        "detail": "sample",
        "next": [
          "sample"
        ]
      }
    }
  },
  "cloudflare.token.create": {
    "input": {
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "includeBootstrap": false,
      "accountId": "sample",
      "zoneId": "sample",
      "zoneName": "sample",
      "bootstrapToken": "sample",
      "tokenName": "sample",
      "expiresOn": "sample",
      "persistConfig": false,
      "storeApiToken": false,
      "returnGeneratedToken": false,
      "reuse": false
    },
    "output": {
      "ok": false,
      "tokenId": "sample",
      "tokenName": "sample",
      "tokenSource": "sample",
      "reused": false,
      "replaced": {
        "tokenId": "sample",
        "revoked": false,
        "reason": "sample"
      },
      "residual": [
        "sample"
      ],
      "apiTokenRef": "sample",
      "generatedToken": "sample",
      "accountId": "sample",
      "zoneId": "sample",
      "permissions": [
        {
          "component": "sample",
          "scope": "sample",
          "permission": "sample",
          "alternatives": [
            "sample"
          ],
          "reason": "sample"
        }
      ]
    }
  },
  "cloudflare.token.requirements.get": {
    "input": {
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "includeBootstrap": false
    },
    "output": {
      "ok": false,
      "components": {
        "workers": false,
        "queues": false,
        "zeroTrustTunnel": false,
        "zeroTrustAccess": false,
        "dns": false,
        "kv": false,
        "durableObjects": false,
        "secretsStore": false,
        "r2": false
      },
      "permissions": [
        {
          "component": "sample",
          "scope": "sample",
          "permission": "sample",
          "alternatives": [
            "sample"
          ],
          "reason": "sample"
        }
      ],
      "bootstrapToken": {
        "requiredForPlatformCreation": false,
        "storeInGoodVibes": false,
        "instructions": [
          "sample"
        ]
      }
    }
  },
  "cloudflare.worker.verify": {
    "input": {
      "workerBaseUrl": "sample",
      "workerClientToken": "sample",
      "workerClientTokenRef": "sample"
    },
    "output": {
      "ok": false,
      "workerHealth": {
        "ok": false,
        "status": 0,
        "error": "sample"
      },
      "daemonBatchProxy": {
        "ok": false,
        "status": 0,
        "error": "sample"
      }
    }
  },
  "companion.chat.attachments.remove": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample",
      "artifactId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messageId": "sample",
      "artifactId": "sample",
      "name": "sample",
      "removed": false,
      "alreadyRemoved": false,
      "messageIds": [
        "sample"
      ]
    }
  },
  "companion.chat.branches.switch": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messageId": "sample",
      "switched": false,
      "supersededMessageIds": [
        "sample"
      ],
      "restoredMessageIds": [
        "sample"
      ]
    }
  },
  "companion.chat.events.stream": {
    "input": {
      "sessionId": "sample"
    },
    "output": {}
  },
  "companion.chat.messages.create": {
    "input": {
      "body": "sample"
    },
    "output": {
      "messageId": "sample"
    }
  },
  "companion.chat.messages.edit": {
    "input": {
      "body": "sample"
    },
    "output": {
      "sessionId": "sample",
      "editedFrom": "sample",
      "messageId": "sample",
      "supersededMessageIds": [
        "sample"
      ],
      "turnStarted": false
    }
  },
  "companion.chat.messages.list": {
    "input": {
      "sessionId": "sample",
      "limit": 0,
      "before": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "content": "sample",
          "contentRevision": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "removedAttachments": [
            {
              "artifactId": "sample",
              "name": "sample",
              "removedAt": 0
            }
          ],
          "createdAt": 0,
          "deliveryState": "cancelled",
          "failureReason": {
            "turnId": "sample",
            "headline": "sample",
            "cause": "sample",
            "changed": {
              "text": "sample",
              "known": false,
              "files": [
                "sample"
              ],
              "commands": 0,
              "messages": 0,
              "unknown": 0
            },
            "attempts": {
              "count": 0,
              "times": [
                0
              ]
            },
            "next": [
              {
                "action": "retry",
                "label": "sample"
              }
            ],
            "also": "sample",
            "tip": {
              "text": "sample",
              "command": "sample"
            },
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ]
          },
          "inReplyTo": "sample",
          "supersededAt": 0,
          "supersededReason": "regenerate",
          "revisionOf": "sample",
          "clientMessageId": "sample"
        }
      ],
      "total": 0,
      "more": false,
      "nextBefore": "sample"
    }
  },
  "companion.chat.messages.retry": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "regeneratedFrom": "sample",
      "supersededMessageIds": [
        "sample"
      ],
      "turnStarted": false
    }
  },
  "companion.chat.messages.search": {
    "input": {
      "query": "sample",
      "limit": 0,
      "cursor": "sample",
      "includeClosed": false
    },
    "output": {
      "query": "sample",
      "items": [
        {
          "sessionId": "sample",
          "sessionTitle": "sample",
          "messageId": "sample",
          "role": "sample",
          "snippet": "sample",
          "createdAt": 0
        }
      ],
      "total": 0,
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "companion.chat.messages.steer": {
    "input": {
      "body": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messageId": "sample",
      "steered": false,
      "cancelledTurnId": "sample",
      "turnStarted": false
    }
  },
  "companion.chat.queuedMessages.delete": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "id": "sample",
      "deleted": false
    }
  },
  "companion.chat.queuedMessages.edit": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample",
      "text": "sample"
    },
    "output": {
      "sessionId": "sample",
      "id": "sample",
      "text": "sample"
    }
  },
  "companion.chat.queuedMessages.list": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "queuedAt": 0,
          "text": "sample"
        }
      ]
    }
  },
  "companion.chat.sessions.close": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "status": "sample"
    }
  },
  "companion.chat.sessions.create": {
    "input": {
      "title": "sample",
      "model": "sample",
      "provider": "sample",
      "reasoningEffort": "none",
      "systemPrompt": "sample",
      "workingDirectory": "sample"
    },
    "output": {
      "sessionId": "sample",
      "createdAt": 0,
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      }
    }
  },
  "companion.chat.sessions.delete": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "deleted": false
    }
  },
  "companion.chat.sessions.get": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "content": "sample",
          "contentRevision": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "removedAttachments": [
            {
              "artifactId": "sample",
              "name": "sample",
              "removedAt": 0
            }
          ],
          "createdAt": 0,
          "deliveryState": "cancelled",
          "failureReason": {
            "turnId": "sample",
            "headline": "sample",
            "cause": "sample",
            "changed": {
              "text": "sample",
              "known": false,
              "files": [
                "sample"
              ],
              "commands": 0,
              "messages": 0,
              "unknown": 0
            },
            "attempts": {
              "count": 0,
              "times": [
                0
              ]
            },
            "next": [
              {
                "action": "retry",
                "label": "sample"
              }
            ],
            "also": "sample",
            "tip": {
              "text": "sample",
              "command": "sample"
            },
            "details": [
              {
                "label": "sample",
                "value": "sample"
              }
            ]
          },
          "inReplyTo": "sample",
          "supersededAt": 0,
          "supersededReason": "regenerate",
          "revisionOf": "sample",
          "clientMessageId": "sample"
        }
      ]
    }
  },
  "companion.chat.sessions.list": {
    "input": {
      "includeClosed": false,
      "limit": 0,
      "cursor": "sample"
    },
    "output": {
      "sessions": [
        {
          "id": "sample",
          "kind": "companion-chat",
          "reasoningEffort": "none",
          "title": "sample",
          "model": "sample",
          "provider": "sample",
          "systemPrompt": "sample",
          "project": "sample",
          "createdBy": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "closedAt": 0,
          "messageCount": 0
        }
      ],
      "totals": {
        "sessions": 0,
        "active": 0,
        "closed": 0
      },
      "hasMore": false,
      "nextCursor": "sample"
    }
  },
  "companion.chat.sessions.reopen": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "status": "sample",
      "reopened": false
    }
  },
  "companion.chat.sessions.update": {
    "input": {
      "title": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "companion-chat",
        "reasoningEffort": "none",
        "title": "sample",
        "model": "sample",
        "provider": "sample",
        "systemPrompt": "sample",
        "project": "sample",
        "createdBy": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "closedAt": 0,
        "messageCount": 0
      }
    }
  },
  "companion.chat.turns.cancel": {
    "input": {
      "sessionId": "sample",
      "turnId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "turnId": "sample",
      "cancelled": false,
      "alreadyCancelled": false,
      "stoppedBeforeStart": false,
      "messageIds": [
        "sample"
      ],
      "partialPersisted": false
    }
  },
  "config.get": {
    "input": {},
    "output": {
      "danger": {},
      "controlPlane": {},
      "web": {},
      "network": {},
      "service": {},
      "providers": {},
      "ui": {},
      "channels": {},
      "watchers": {},
      "memory": {}
    }
  },
  "config.reset": {
    "input": {
      "key": "sample"
    },
    "output": {
      "success": false,
      "key": "sample",
      "value": "sample",
      "persistedTo": "sample",
      "tier": "sample",
      "daemonOwned": false
    }
  },
  "config.set": {
    "input": {
      "key": "sample",
      "value": "sample"
    },
    "output": {
      "success": false,
      "key": "sample",
      "value": "sample",
      "persistedTo": "sample",
      "tier": "sample",
      "daemonOwned": false
    }
  },
  "config.setMany": {
    "input": {
      "entries": [
        {
          "key": "sample",
          "value": "sample"
        }
      ]
    },
    "output": {
      "success": false,
      "revision": 0,
      "entries": [
        {
          "key": "sample",
          "value": "sample",
          "persistedTo": "sample",
          "tier": "sample",
          "effectiveOrigin": "sample",
          "daemonOwned": false
        }
      ]
    }
  },
  "credentials.delete": {
    "input": {
      "key": "sample"
    },
    "output": {
      "success": false,
      "key": "sample",
      "secretKey": "sample",
      "scope": "sample",
      "cleared": false
    }
  },
  "credentials.get": {
    "input": {
      "key": "sample"
    },
    "output": {
      "available": false,
      "credentials": [
        {
          "key": "sample",
          "configured": false,
          "usable": false,
          "source": "sample",
          "scope": "sample",
          "secure": false,
          "overriddenByEnv": false,
          "refSource": "sample",
          "reference": "not-checked"
        }
      ]
    }
  },
  "credentials.set": {
    "input": {
      "key": "sample",
      "value": "sample"
    },
    "output": {
      "success": false,
      "key": "sample",
      "secretKey": "sample",
      "scope": "sample",
      "reference": "sample",
      "configScope": "sample",
      "ownership": "sample",
      "credentialScope": "sample"
    }
  },
  "continuity.snapshot": {
    "input": {},
    "output": {
      "sessionId": "sample",
      "status": "sample",
      "recoveryState": "sample",
      "lastSessionPointer": "sample",
      "recoveryFilePresent": false,
      "recoveryFile": {
        "title": "sample",
        "timestamp": 0,
        "sessionId": "sample",
        "returnContext": {
          "activityLabel": "sample",
          "statusLabel": "sample",
          "lastUserPrompt": "sample",
          "lastAssistantReply": "sample",
          "pendingApprovals": 0,
          "toolCallCount": 0,
          "toolResultCount": 0,
          "assistantTurnCount": 0,
          "userTurnCount": 0,
          "lastRole": "sample",
          "activeTasks": 0,
          "blockedTasks": 0,
          "remoteContracts": 0,
          "remoteRunners": [
            "sample"
          ],
          "worktreeCount": 0,
          "worktreePaths": [
            "sample"
          ],
          "openPanels": [
            "sample"
          ],
          "lines": [
            "sample"
          ],
          "assistedNarrative": "sample"
        }
      }
    }
  },
  "contracts.budget": {
    "input": {
      "contractId": "sample",
      "maxCostUsd": 0,
      "maxTokens": 0
    },
    "output": {
      "budget": {
        "maxTokens": 0,
        "maxCostUsd": 0
      }
    }
  },
  "contracts.cancel": {
    "input": {
      "contractId": "sample",
      "reason": "sample"
    },
    "output": {
      "cancelled": false
    }
  },
  "contracts.dispatch": {
    "input": {
      "ask": "sample",
      "workspaceRoot": "sample",
      "idempotencyKey": "sample"
    },
    "output": {
      "contract": {
        "originalSource": {
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "conversationContext": [
            {
              "role": "user",
              "content": "sample"
            }
          ],
          "selectedDiffContext": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0,
            "unifiedDiff": "sample",
            "provenance": {
              "kind": "session",
              "sessionId": "sample",
              "baselineCheckpointId": "sample",
              "latestCheckpointId": "sample"
            }
          }
        },
        "taskEvidence": "sample",
        "reviewInventory": {
          "paths": [
            "sample"
          ],
          "source": "git",
          "errors": [
            "sample"
          ]
        },
        "reviewExclusions": [
          {
            "files": [
              "sample"
            ],
            "reason": "sample"
          }
        ],
        "nativeSource": {
          "sourceId": "sample",
          "sourceRevision": "sample",
          "inputRevision": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "attachments": [
            {
              "artifactId": "sample",
              "label": "sample",
              "filename": "sample",
              "mimeType": "sample",
              "sizeBytes": 0
            }
          ]
        },
        "nativeDecisions": {
          "schemaVersion": 1,
          "history": [
            {
              "schemaVersion": 1,
              "stage": "shape",
              "targetId": "sample",
              "decision": {
                "schemaVersion": 1,
                "decisionId": "sample",
                "binding": {
                  "sourceId": "sample",
                  "inputRevision": "sample",
                  "actionId": "sample",
                  "actionRevision": "sample",
                  "authorityId": "sample",
                  "authorityRevision": "sample",
                  "scopeId": "sample",
                  "scopeRevision": "sample"
                },
                "judgmentDecisionIds": [
                  "sample"
                ],
                "evidence": [
                  {
                    "id": "sample",
                    "revision": "sample"
                  }
                ],
                "summary": "sample",
                "outcome": "act"
              },
              "operationRevision": "sample"
            }
          ],
          "pending": {},
          "spent": {},
          "plannerOutputs": {},
          "attemptChoices": {},
          "attemptedChoices": {}
        },
        "nativeProgress": {
          "schemaVersion": 1,
          "state": "deciding",
          "stage": "sample",
          "targetId": "sample",
          "until": {
            "id": "sample",
            "revision": "sample"
          }
        },
        "nativeWaiting": {
          "schemaVersion": 1,
          "requests": [
            {
              "logicalRequestId": "sample",
              "attempt": {
                "attempt": 0,
                "endpointIndex": 0,
                "dispatched": false,
                "endpointKind": "hosted",
                "requestedModel": "sample",
                "latencyMs": 0,
                "outcome": "answered",
                "requestId": "sample",
                "status": 0
              },
              "elapsedMs": 0,
              "nextDelayMs": 0
            }
          ]
        },
        "durableAdmission": {
          "schemaVersion": 1,
          "key": {
            "workId": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "attemptId": "sample"
          },
          "binding": {
            "sourceId": "sample",
            "inputRevision": "sample",
            "actionId": "sample",
            "actionRevision": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopeId": "sample",
            "scopeRevision": "sample"
          },
          "input": {
            "ask": "sample",
            "sessionId": "sample",
            "origin": "turn",
            "projectRoot": "sample",
            "nativeSource": {
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputRevision": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "goal": "sample",
              "criteria": [
                "sample"
              ],
              "attachments": [
                {
                  "artifactId": "sample",
                  "label": "sample",
                  "filename": "sample",
                  "mimeType": "sample",
                  "sizeBytes": 0
                }
              ]
            },
            "proposedUnits": [
              {
                "task": "sample",
                "template": "sample"
              }
            ],
            "parentAgentId": "sample",
            "budget": {
              "maxTokens": 0,
              "maxCostUsd": 0
            },
            "isolation": "auto",
            "selectedModel": {
              "id": "sample",
              "provider": "sample",
              "registryKey": "sample",
              "displayName": "sample"
            },
            "taskEvidence": "sample"
          },
          "contractId": "sample",
          "ownerAgentId": "sample",
          "payloadRevision": "sample"
        },
        "durableLaunchState": "prepared",
        "inputSnapshot": {
          "version": 1,
          "id": "sample",
          "sourceRoot": "sample",
          "sourceIdentity": "sample",
          "gitIdentity": "sample",
          "ownerHead": "sample",
          "ownerRef": "sample",
          "indexFingerprint": "sample",
          "inputTree": "sample",
          "inputCommit": "sample",
          "capturedAt": 0,
          "dirty": false,
          "exclusions": [
            "sample"
          ],
          "files": [
            {
              "path": "sample",
              "kind": "file",
              "mode": "100644",
              "oid": "sample",
              "identity": "sample",
              "digest": "sample"
            }
          ]
        },
        "id": "sample",
        "schemaVersion": 0,
        "sessionId": "sample",
        "origin": "turn",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "ownerPrincipalId": "sample",
        "sessionCreatedForDispatch": false,
        "ask": "sample",
        "selectedModel": {
          "id": "sample",
          "provider": "sample",
          "registryKey": "sample",
          "displayName": "sample"
        },
        "ownerAgentId": "sample",
        "parentAgentId": "sample",
        "projectRoot": "sample",
        "isolation": "worktree",
        "requestedIsolation": "auto",
        "branch": "sample",
        "worktreePath": "sample",
        "baseBranch": "sample",
        "baseline": {
          "version": 2,
          "head": "sample",
          "dirty": {}
        },
        "sessionMode": false,
        "proposedUnits": [
          {
            "task": "sample",
            "template": "sample"
          }
        ],
        "draftPlan": {
          "goal": "sample",
          "units": [
            {
              "id": "sample",
              "title": "sample",
              "brief": "sample",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0
            }
          ]
        },
        "budget": {
          "maxTokens": 0,
          "maxCostUsd": 0
        },
        "goal": "sample",
        "criteria": [
          {
            "id": "sample",
            "text": "sample",
            "origin": "stated",
            "quote": "sample",
            "serves": [
              "sample"
            ],
            "contribution": {
              "kind": "outcome",
              "reason": "sample",
              "verification": "sample"
            },
            "disposition": "judged",
            "dispositionReason": "sample",
            "status": "unread",
            "readings": [
              {
                "checkId": "sample",
                "at": 0,
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act",
                "severity": "critical",
                "decisionId": "sample",
                "severityDecisionId": "sample",
                "rationale": "sample"
              }
            ]
          }
        ],
        "groups": [
          {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "kind": "work",
            "repairs": {
              "scope": "unit",
              "targetId": "sample",
              "criterionIds": [
                "sample"
              ],
              "conflict": {
                "branch": "sample",
                "files": [
                  "sample"
                ]
              }
            },
            "dependsOn": [
              "sample"
            ],
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "unitIds": [
              "sample"
            ],
            "status": "pending",
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "fixRounds": 0,
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            }
          }
        ],
        "units": [
          {
            "id": "sample",
            "groupId": "sample",
            "title": "sample",
            "goal": "sample",
            "brief": "sample",
            "role": "implement",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0,
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "status": "pending",
            "agentIds": [
              "sample"
            ],
            "activeAgentId": "sample",
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "nudges": [
              {
                "id": "sample",
                "checkId": "sample",
                "at": 0,
                "kinds": [
                  "unmet"
                ],
                "criterionIds": [
                  "sample"
                ],
                "text": "sample",
                "delivery": "hold",
                "agentId": "sample",
                "consumedAt": 0
              }
            ],
            "fixRounds": 0,
            "freshAgents": 0,
            "transportRetries": 0,
            "touchedPaths": [
              "sample"
            ],
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "answer": "sample",
            "lastOutput": "sample",
            "readEvidence": [
              {
                "path": "sample",
                "returnedRanges": [
                  "sample"
                ],
                "returnedLines": 0,
                "returnedContent": "sample",
                "contentKind": "declared-reference"
              }
            ],
            "commandEvidence": [
              {
                "agentId": "sample",
                "callId": "sample",
                "turn": 0,
                "callIndex": 0,
                "command": "sample",
                "success": false,
                "head": "sample"
              }
            ],
            "lastReport": {
              "version": 1,
              "summary": "sample",
              "filesCreated": [
                "sample"
              ],
              "filesModified": [
                "sample"
              ],
              "filesDeleted": [
                "sample"
              ],
              "archetype": "engineer",
              "gatheredContext": [
                "sample"
              ],
              "plannedActions": [
                "sample"
              ],
              "appliedChanges": [
                "sample"
              ],
              "decisions": [
                {
                  "what": "sample",
                  "why": "sample"
                }
              ],
              "issues": [
                "sample"
              ],
              "uncertainties": [
                "sample"
              ]
            },
            "failureReason": "sample",
            "failureKind": "transport",
            "dropped": "sample",
            "heardAt": 0,
            "attemptOf": "sample",
            "attemptIndex": 0,
            "attemptSelection": {
              "engineGroupId": "sample",
              "candidateIds": [
                "sample"
              ],
              "proposedId": "sample",
              "outcome": "act",
              "reasons": "sample",
              "decisionId": "sample",
              "pickedId": "sample"
            },
            "attemptUnits": [
              {
                "id": "sample",
                "groupId": "sample",
                "title": "sample",
                "goal": "sample",
                "brief": "sample",
                "role": "implement",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0,
                "criteria": [
                  {
                    "id": "sample",
                    "text": "sample",
                    "origin": "stated",
                    "quote": "sample",
                    "serves": [
                      "sample"
                    ],
                    "contribution": {
                      "kind": "outcome",
                      "reason": "sample",
                      "verification": "sample"
                    },
                    "disposition": "judged",
                    "dispositionReason": "sample",
                    "status": "unread",
                    "readings": [
                      {
                        "checkId": "sample",
                        "at": 0,
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act",
                        "severity": "critical",
                        "decisionId": "sample",
                        "severityDecisionId": "sample",
                        "rationale": "sample"
                      }
                    ]
                  }
                ],
                "status": "pending",
                "agentIds": [
                  "sample"
                ],
                "activeAgentId": "sample",
                "route": {
                  "model": "sample",
                  "provider": "sample",
                  "fallbackModels": [
                    "sample"
                  ],
                  "routing": {
                    "providerSelection": "inherit-current",
                    "providerFailurePolicy": "ordered-fallbacks",
                    "fallbackModels": [
                      "sample"
                    ]
                  },
                  "reasoningEffort": "sample",
                  "reason": "sample"
                },
                "checks": [
                  {
                    "id": "sample",
                    "at": 0,
                    "trigger": "turn-end",
                    "claims": {
                      "kind": "files_verified",
                      "summary": "sample"
                    },
                    "gates": [
                      {
                        "gate": "sample",
                        "passed": false,
                        "output": "sample",
                        "durationMs": 0,
                        "skipped": false,
                        "outcome": "passed",
                        "required": false,
                        "reason": "sample",
                        "completion": {
                          "kind": "command-exit",
                          "exitCode": 0
                        },
                        "provenance": {
                          "sourceBefore": "sample",
                          "sourceAfter": "sample",
                          "definitionBefore": "sample",
                          "definitionAfter": "sample",
                          "root": "sample",
                          "scope": [
                            "sample"
                          ]
                        },
                        "backend": "bubblewrap"
                      }
                    ],
                    "goal": {
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act"
                    },
                    "quality": {
                      "placeholder": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "tests_weakened": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "breaks_existing": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "out_of_scope": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "hidden_failure": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "unsupported_claims": {
                        "verdict": "yes",
                        "outcome": "act"
                      }
                    },
                    "result": "pass",
                    "problems": [
                      "unmet"
                    ],
                    "qualityProblems": [
                      "placeholder"
                    ],
                    "decisionIds": [
                      "sample"
                    ],
                    "notJudged": "sample",
                    "evidenceDigest": "sample",
                    "reviewedFiles": [
                      {
                        "path": "sample",
                        "sha256": "sample"
                      }
                    ]
                  }
                ],
                "nudges": [
                  {
                    "id": "sample",
                    "checkId": "sample",
                    "at": 0,
                    "kinds": [
                      "unmet"
                    ],
                    "criterionIds": [
                      "sample"
                    ],
                    "text": "sample",
                    "delivery": "hold",
                    "agentId": "sample",
                    "consumedAt": 0
                  }
                ],
                "fixRounds": 0,
                "freshAgents": 0,
                "transportRetries": 0,
                "touchedPaths": [
                  "sample"
                ],
                "baseline": {
                  "version": 2,
                  "head": "sample",
                  "dirty": {}
                },
                "usage": {
                  "inputTokens": 0,
                  "outputTokens": 0,
                  "cacheReadTokens": 0,
                  "cacheWriteTokens": 0,
                  "reasoningTokens": 0,
                  "llmCallCount": 0,
                  "turnCount": 0,
                  "toolCallCount": 0,
                  "costUsd": 0,
                  "costState": "priced",
                  "costSource": "user",
                  "pricingAsOf": "sample"
                },
                "answer": "sample",
                "lastOutput": "sample",
                "readEvidence": [
                  {
                    "path": "sample",
                    "returnedRanges": [
                      "sample"
                    ],
                    "returnedLines": 0,
                    "returnedContent": "sample",
                    "contentKind": "declared-reference"
                  }
                ],
                "commandEvidence": [
                  {
                    "agentId": "sample",
                    "callId": "sample",
                    "turn": 0,
                    "callIndex": 0,
                    "command": "sample",
                    "success": false,
                    "head": "sample"
                  }
                ],
                "lastReport": {
                  "version": 1,
                  "summary": "sample",
                  "filesCreated": [
                    "sample"
                  ],
                  "filesModified": [
                    "sample"
                  ],
                  "filesDeleted": [
                    "sample"
                  ],
                  "archetype": "engineer",
                  "gatheredContext": [
                    "sample"
                  ],
                  "plannedActions": [
                    "sample"
                  ],
                  "appliedChanges": [
                    "sample"
                  ],
                  "decisions": [
                    {
                      "what": "sample",
                      "why": "sample"
                    }
                  ],
                  "issues": [
                    "sample"
                  ],
                  "uncertainties": [
                    "sample"
                  ]
                },
                "failureReason": "sample",
                "failureKind": "transport",
                "dropped": "sample",
                "heardAt": 0,
                "attemptOf": "sample",
                "attemptIndex": 0,
                "attemptSelection": {
                  "engineGroupId": "sample",
                  "candidateIds": [
                    "sample"
                  ],
                  "proposedId": "sample",
                  "outcome": "act",
                  "reasons": "sample",
                  "decisionId": "sample",
                  "pickedId": "sample"
                }
              }
            ]
          }
        ],
        "shape": {
          "forbids_delegation": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "requests_parallel_agents": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "forbids_writing": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "asks_for_attempts": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "project_review": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "decisionIds": [
            "sample"
          ]
        },
        "status": "queued",
        "statusBeforeOwner": "queued",
        "resumeFrom": "queued",
        "checks": [
          {
            "id": "sample",
            "at": 0,
            "trigger": "turn-end",
            "claims": {
              "kind": "files_verified",
              "summary": "sample"
            },
            "gates": [
              {
                "gate": "sample",
                "passed": false,
                "output": "sample",
                "durationMs": 0,
                "skipped": false,
                "outcome": "passed",
                "required": false,
                "reason": "sample",
                "completion": {
                  "kind": "command-exit",
                  "exitCode": 0
                },
                "provenance": {
                  "sourceBefore": "sample",
                  "sourceAfter": "sample",
                  "definitionBefore": "sample",
                  "definitionAfter": "sample",
                  "root": "sample",
                  "scope": [
                    "sample"
                  ]
                },
                "backend": "bubblewrap"
              }
            ],
            "goal": {
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act"
            },
            "quality": {
              "placeholder": {
                "verdict": "yes",
                "outcome": "act"
              },
              "tests_weakened": {
                "verdict": "yes",
                "outcome": "act"
              },
              "breaks_existing": {
                "verdict": "yes",
                "outcome": "act"
              },
              "out_of_scope": {
                "verdict": "yes",
                "outcome": "act"
              },
              "hidden_failure": {
                "verdict": "yes",
                "outcome": "act"
              },
              "unsupported_claims": {
                "verdict": "yes",
                "outcome": "act"
              }
            },
            "result": "pass",
            "problems": [
              "unmet"
            ],
            "qualityProblems": [
              "placeholder"
            ],
            "decisionIds": [
              "sample"
            ],
            "notJudged": "sample",
            "evidenceDigest": "sample",
            "reviewedFiles": [
              {
                "path": "sample",
                "sha256": "sample"
              }
            ]
          }
        ],
        "fixRounds": 0,
        "escalations": [
          {
            "id": "sample",
            "at": 0,
            "scope": "plan",
            "targetId": "sample",
            "reason": "plan-unresolved",
            "question": "sample",
            "unmetCriterionIds": [
              "sample"
            ],
            "decisionIds": [
              "sample"
            ],
            "failurePause": true,
            "recheckPending": {
              "summary": "sample"
            },
            "resolvedAt": 0,
            "reply": {
              "text": "sample",
              "reading": "approve",
              "outcome": "act",
              "decisionId": "sample"
            }
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "at": 0,
            "action": "created",
            "targetId": "sample",
            "reason": "sample",
            "decisionIds": [
              "sample"
            ],
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "record": {
              "kind": "fix-scheduled"
            }
          }
        ],
        "usage": {
          "inputTokens": 0,
          "outputTokens": 0,
          "cacheReadTokens": 0,
          "cacheWriteTokens": 0,
          "reasoningTokens": 0,
          "llmCallCount": 0,
          "turnCount": 0,
          "toolCallCount": 0,
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample"
        },
        "judgmentUsage": {
          "calls": 0,
          "inputTokens": 0,
          "outputTokens": 0
        },
        "plannerAgentIds": [
          "sample"
        ],
        "agentUsage": {},
        "answer": "sample",
        "statusLine": "sample",
        "planningPhase": "sample",
        "commit": {
          "status": "committed",
          "hash": "sample",
          "note": "sample"
        },
        "budgetSetByOwner": false,
        "heldChange": {
          "at": 0,
          "step": "sample",
          "said": "sample"
        },
        "failureKind": "transport",
        "error": "sample",
        "createdAt": 0,
        "completedAt": 0,
        "statusChangedAt": 0
      },
      "ownerAgentId": "sample",
      "replayed": false
    }
  },
  "contracts.get": {
    "input": {
      "contractId": "sample",
      "includeInputFiles": false
    },
    "output": {
      "originalSource": {
        "goal": "sample",
        "criteria": [
          "sample"
        ],
        "conversationContext": [
          {
            "role": "user",
            "content": "sample"
          }
        ],
        "selectedDiffContext": {
          "kind": "session",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "fileIndex": 0,
          "hunkIndex": 0,
          "unifiedDiff": "sample",
          "provenance": {
            "kind": "session",
            "sessionId": "sample",
            "baselineCheckpointId": "sample",
            "latestCheckpointId": "sample"
          }
        }
      },
      "taskEvidence": "sample",
      "reviewInventory": {
        "paths": [
          "sample"
        ],
        "source": "git",
        "errors": [
          "sample"
        ]
      },
      "reviewExclusions": [
        {
          "files": [
            "sample"
          ],
          "reason": "sample"
        }
      ],
      "nativeSource": {
        "sourceId": "sample",
        "sourceRevision": "sample",
        "inputRevision": "sample",
        "criteriaId": "sample",
        "criteriaRevision": "sample",
        "goal": "sample",
        "criteria": [
          "sample"
        ],
        "attachments": [
          {
            "artifactId": "sample",
            "label": "sample",
            "filename": "sample",
            "mimeType": "sample",
            "sizeBytes": 0
          }
        ]
      },
      "nativeDecisions": {
        "schemaVersion": 1,
        "history": [
          {
            "schemaVersion": 1,
            "stage": "shape",
            "targetId": "sample",
            "decision": {
              "schemaVersion": 1,
              "decisionId": "sample",
              "binding": {
                "sourceId": "sample",
                "inputRevision": "sample",
                "actionId": "sample",
                "actionRevision": "sample",
                "authorityId": "sample",
                "authorityRevision": "sample",
                "scopeId": "sample",
                "scopeRevision": "sample"
              },
              "judgmentDecisionIds": [
                "sample"
              ],
              "evidence": [
                {
                  "id": "sample",
                  "revision": "sample"
                }
              ],
              "summary": "sample",
              "outcome": "act"
            },
            "operationRevision": "sample"
          }
        ],
        "pending": {},
        "spent": {},
        "plannerOutputs": {},
        "attemptChoices": {},
        "attemptedChoices": {}
      },
      "nativeProgress": {
        "schemaVersion": 1,
        "state": "deciding",
        "stage": "sample",
        "targetId": "sample",
        "until": {
          "id": "sample",
          "revision": "sample"
        }
      },
      "nativeWaiting": {
        "schemaVersion": 1,
        "requests": [
          {
            "logicalRequestId": "sample",
            "attempt": {
              "attempt": 0,
              "endpointIndex": 0,
              "dispatched": false,
              "endpointKind": "hosted",
              "requestedModel": "sample",
              "latencyMs": 0,
              "outcome": "answered",
              "requestId": "sample",
              "status": 0
            },
            "elapsedMs": 0,
            "nextDelayMs": 0
          }
        ]
      },
      "durableAdmission": {
        "schemaVersion": 1,
        "key": {
          "workId": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "attemptId": "sample"
        },
        "binding": {
          "sourceId": "sample",
          "inputRevision": "sample",
          "actionId": "sample",
          "actionRevision": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopeId": "sample",
          "scopeRevision": "sample"
        },
        "input": {
          "ask": "sample",
          "sessionId": "sample",
          "origin": "turn",
          "projectRoot": "sample",
          "nativeSource": {
            "sourceId": "sample",
            "sourceRevision": "sample",
            "inputRevision": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "attachments": [
              {
                "artifactId": "sample",
                "label": "sample",
                "filename": "sample",
                "mimeType": "sample",
                "sizeBytes": 0
              }
            ]
          },
          "proposedUnits": [
            {
              "task": "sample",
              "template": "sample"
            }
          ],
          "parentAgentId": "sample",
          "budget": {
            "maxTokens": 0,
            "maxCostUsd": 0
          },
          "isolation": "auto",
          "selectedModel": {
            "id": "sample",
            "provider": "sample",
            "registryKey": "sample",
            "displayName": "sample"
          },
          "taskEvidence": "sample"
        },
        "contractId": "sample",
        "ownerAgentId": "sample",
        "payloadRevision": "sample"
      },
      "durableLaunchState": "prepared",
      "inputSnapshot": {
        "version": 1,
        "id": "sample",
        "sourceRoot": "sample",
        "sourceIdentity": "sample",
        "gitIdentity": "sample",
        "ownerHead": "sample",
        "ownerRef": "sample",
        "indexFingerprint": "sample",
        "inputTree": "sample",
        "inputCommit": "sample",
        "capturedAt": 0,
        "dirty": false,
        "exclusions": [
          "sample"
        ],
        "files": [
          {
            "path": "sample",
            "kind": "file",
            "mode": "100644",
            "oid": "sample",
            "identity": "sample",
            "digest": "sample"
          }
        ]
      },
      "id": "sample",
      "schemaVersion": 0,
      "sessionId": "sample",
      "origin": "turn",
      "clientOrigin": {
        "host": "sample",
        "program": "sample",
        "pid": 0,
        "startedAt": 0,
        "processIdentity": "sample",
        "device": "sample",
        "principal": "sample",
        "sessionId": "sample",
        "projectRoot": "sample",
        "detached": false,
        "alive": false
      },
      "ownerPrincipalId": "sample",
      "sessionCreatedForDispatch": false,
      "ask": "sample",
      "selectedModel": {
        "id": "sample",
        "provider": "sample",
        "registryKey": "sample",
        "displayName": "sample"
      },
      "ownerAgentId": "sample",
      "parentAgentId": "sample",
      "projectRoot": "sample",
      "isolation": "worktree",
      "requestedIsolation": "auto",
      "branch": "sample",
      "worktreePath": "sample",
      "baseBranch": "sample",
      "baseline": {
        "version": 2,
        "head": "sample",
        "dirty": {}
      },
      "sessionMode": false,
      "proposedUnits": [
        {
          "task": "sample",
          "template": "sample"
        }
      ],
      "draftPlan": {
        "goal": "sample",
        "units": [
          {
            "id": "sample",
            "title": "sample",
            "brief": "sample",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0
          }
        ]
      },
      "budget": {
        "maxTokens": 0,
        "maxCostUsd": 0
      },
      "goal": "sample",
      "criteria": [
        {
          "id": "sample",
          "text": "sample",
          "origin": "stated",
          "quote": "sample",
          "serves": [
            "sample"
          ],
          "contribution": {
            "kind": "outcome",
            "reason": "sample",
            "verification": "sample"
          },
          "disposition": "judged",
          "dispositionReason": "sample",
          "status": "unread",
          "readings": [
            {
              "checkId": "sample",
              "at": 0,
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act",
              "severity": "critical",
              "decisionId": "sample",
              "severityDecisionId": "sample",
              "rationale": "sample"
            }
          ]
        }
      ],
      "groups": [
        {
          "id": "sample",
          "title": "sample",
          "goal": "sample",
          "kind": "work",
          "repairs": {
            "scope": "unit",
            "targetId": "sample",
            "criterionIds": [
              "sample"
            ],
            "conflict": {
              "branch": "sample",
              "files": [
                "sample"
              ]
            }
          },
          "dependsOn": [
            "sample"
          ],
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "unitIds": [
            "sample"
          ],
          "status": "pending",
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "fixRounds": 0,
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          }
        }
      ],
      "units": [
        {
          "id": "sample",
          "groupId": "sample",
          "title": "sample",
          "goal": "sample",
          "brief": "sample",
          "role": "implement",
          "dependsOn": [
            "sample"
          ],
          "files": [
            "sample"
          ],
          "attempts": 0,
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "status": "pending",
          "agentIds": [
            "sample"
          ],
          "activeAgentId": "sample",
          "route": {
            "model": "sample",
            "provider": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "reasoningEffort": "sample",
            "reason": "sample"
          },
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "nudges": [
            {
              "id": "sample",
              "checkId": "sample",
              "at": 0,
              "kinds": [
                "unmet"
              ],
              "criterionIds": [
                "sample"
              ],
              "text": "sample",
              "delivery": "hold",
              "agentId": "sample",
              "consumedAt": 0
            }
          ],
          "fixRounds": 0,
          "freshAgents": 0,
          "transportRetries": 0,
          "touchedPaths": [
            "sample"
          ],
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "answer": "sample",
          "lastOutput": "sample",
          "readEvidence": [
            {
              "path": "sample",
              "returnedRanges": [
                "sample"
              ],
              "returnedLines": 0,
              "returnedContent": "sample",
              "contentKind": "declared-reference"
            }
          ],
          "commandEvidence": [
            {
              "agentId": "sample",
              "callId": "sample",
              "turn": 0,
              "callIndex": 0,
              "command": "sample",
              "success": false,
              "head": "sample"
            }
          ],
          "lastReport": {
            "version": 1,
            "summary": "sample",
            "filesCreated": [
              "sample"
            ],
            "filesModified": [
              "sample"
            ],
            "filesDeleted": [
              "sample"
            ],
            "archetype": "engineer",
            "gatheredContext": [
              "sample"
            ],
            "plannedActions": [
              "sample"
            ],
            "appliedChanges": [
              "sample"
            ],
            "decisions": [
              {
                "what": "sample",
                "why": "sample"
              }
            ],
            "issues": [
              "sample"
            ],
            "uncertainties": [
              "sample"
            ]
          },
          "failureReason": "sample",
          "failureKind": "transport",
          "dropped": "sample",
          "heardAt": 0,
          "attemptOf": "sample",
          "attemptIndex": 0,
          "attemptSelection": {
            "engineGroupId": "sample",
            "candidateIds": [
              "sample"
            ],
            "proposedId": "sample",
            "outcome": "act",
            "reasons": "sample",
            "decisionId": "sample",
            "pickedId": "sample"
          },
          "attemptUnits": [
            {
              "id": "sample",
              "groupId": "sample",
              "title": "sample",
              "goal": "sample",
              "brief": "sample",
              "role": "implement",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0,
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "status": "pending",
              "agentIds": [
                "sample"
              ],
              "activeAgentId": "sample",
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "nudges": [
                {
                  "id": "sample",
                  "checkId": "sample",
                  "at": 0,
                  "kinds": [
                    "unmet"
                  ],
                  "criterionIds": [
                    "sample"
                  ],
                  "text": "sample",
                  "delivery": "hold",
                  "agentId": "sample",
                  "consumedAt": 0
                }
              ],
              "fixRounds": 0,
              "freshAgents": 0,
              "transportRetries": 0,
              "touchedPaths": [
                "sample"
              ],
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "answer": "sample",
              "lastOutput": "sample",
              "readEvidence": [
                {
                  "path": "sample",
                  "returnedRanges": [
                    "sample"
                  ],
                  "returnedLines": 0,
                  "returnedContent": "sample",
                  "contentKind": "declared-reference"
                }
              ],
              "commandEvidence": [
                {
                  "agentId": "sample",
                  "callId": "sample",
                  "turn": 0,
                  "callIndex": 0,
                  "command": "sample",
                  "success": false,
                  "head": "sample"
                }
              ],
              "lastReport": {
                "version": 1,
                "summary": "sample",
                "filesCreated": [
                  "sample"
                ],
                "filesModified": [
                  "sample"
                ],
                "filesDeleted": [
                  "sample"
                ],
                "archetype": "engineer",
                "gatheredContext": [
                  "sample"
                ],
                "plannedActions": [
                  "sample"
                ],
                "appliedChanges": [
                  "sample"
                ],
                "decisions": [
                  {
                    "what": "sample",
                    "why": "sample"
                  }
                ],
                "issues": [
                  "sample"
                ],
                "uncertainties": [
                  "sample"
                ]
              },
              "failureReason": "sample",
              "failureKind": "transport",
              "dropped": "sample",
              "heardAt": 0,
              "attemptOf": "sample",
              "attemptIndex": 0,
              "attemptSelection": {
                "engineGroupId": "sample",
                "candidateIds": [
                  "sample"
                ],
                "proposedId": "sample",
                "outcome": "act",
                "reasons": "sample",
                "decisionId": "sample",
                "pickedId": "sample"
              }
            }
          ]
        }
      ],
      "shape": {
        "forbids_delegation": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "requests_parallel_agents": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "forbids_writing": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "asks_for_attempts": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "project_review": {
          "verdict": "yes",
          "probability": 0,
          "outcome": "act"
        },
        "decisionIds": [
          "sample"
        ]
      },
      "status": "queued",
      "statusBeforeOwner": "queued",
      "resumeFrom": "queued",
      "checks": [
        {
          "id": "sample",
          "at": 0,
          "trigger": "turn-end",
          "claims": {
            "kind": "files_verified",
            "summary": "sample"
          },
          "gates": [
            {
              "gate": "sample",
              "passed": false,
              "output": "sample",
              "durationMs": 0,
              "skipped": false,
              "outcome": "passed",
              "required": false,
              "reason": "sample",
              "completion": {
                "kind": "command-exit",
                "exitCode": 0
              },
              "provenance": {
                "sourceBefore": "sample",
                "sourceAfter": "sample",
                "definitionBefore": "sample",
                "definitionAfter": "sample",
                "root": "sample",
                "scope": [
                  "sample"
                ]
              },
              "backend": "bubblewrap"
            }
          ],
          "goal": {
            "probabilityUnmet": 0,
            "verdict": "met",
            "outcome": "act"
          },
          "quality": {
            "placeholder": {
              "verdict": "yes",
              "outcome": "act"
            },
            "tests_weakened": {
              "verdict": "yes",
              "outcome": "act"
            },
            "breaks_existing": {
              "verdict": "yes",
              "outcome": "act"
            },
            "out_of_scope": {
              "verdict": "yes",
              "outcome": "act"
            },
            "hidden_failure": {
              "verdict": "yes",
              "outcome": "act"
            },
            "unsupported_claims": {
              "verdict": "yes",
              "outcome": "act"
            }
          },
          "result": "pass",
          "problems": [
            "unmet"
          ],
          "qualityProblems": [
            "placeholder"
          ],
          "decisionIds": [
            "sample"
          ],
          "notJudged": "sample",
          "evidenceDigest": "sample",
          "reviewedFiles": [
            {
              "path": "sample",
              "sha256": "sample"
            }
          ]
        }
      ],
      "fixRounds": 0,
      "escalations": [
        {
          "id": "sample",
          "at": 0,
          "scope": "plan",
          "targetId": "sample",
          "reason": "plan-unresolved",
          "question": "sample",
          "unmetCriterionIds": [
            "sample"
          ],
          "decisionIds": [
            "sample"
          ],
          "failurePause": true,
          "recheckPending": {
            "summary": "sample"
          },
          "resolvedAt": 0,
          "reply": {
            "text": "sample",
            "reading": "approve",
            "outcome": "act",
            "decisionId": "sample"
          }
        }
      ],
      "decisions": [
        {
          "id": "sample",
          "at": 0,
          "action": "created",
          "targetId": "sample",
          "reason": "sample",
          "decisionIds": [
            "sample"
          ],
          "route": {
            "model": "sample",
            "provider": "sample",
            "fallbackModels": [
              "sample"
            ],
            "routing": {
              "providerSelection": "inherit-current",
              "providerFailurePolicy": "ordered-fallbacks",
              "fallbackModels": [
                "sample"
              ]
            },
            "reasoningEffort": "sample",
            "reason": "sample"
          },
          "record": {
            "kind": "fix-scheduled"
          }
        }
      ],
      "usage": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "llmCallCount": 0,
        "turnCount": 0,
        "toolCallCount": 0,
        "costUsd": 0,
        "costState": "priced",
        "costSource": "user",
        "pricingAsOf": "sample"
      },
      "judgmentUsage": {
        "calls": 0,
        "inputTokens": 0,
        "outputTokens": 0
      },
      "plannerAgentIds": [
        "sample"
      ],
      "agentUsage": {},
      "answer": "sample",
      "statusLine": "sample",
      "planningPhase": "sample",
      "commit": {
        "status": "committed",
        "hash": "sample",
        "note": "sample"
      },
      "budgetSetByOwner": false,
      "heldChange": {
        "at": 0,
        "step": "sample",
        "said": "sample"
      },
      "failureKind": "transport",
      "error": "sample",
      "createdAt": 0,
      "completedAt": 0,
      "statusChangedAt": 0
    }
  },
  "contracts.list": {
    "input": {
      "sessionId": "sample",
      "includeTerminal": false
    },
    "output": {
      "contracts": [
        {
          "originalSource": {
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "conversationContext": [
              {
                "role": "user",
                "content": "sample"
              }
            ],
            "selectedDiffContext": {
              "kind": "session",
              "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "fileIndex": 0,
              "hunkIndex": 0,
              "unifiedDiff": "sample",
              "provenance": {
                "kind": "session",
                "sessionId": "sample",
                "baselineCheckpointId": "sample",
                "latestCheckpointId": "sample"
              }
            }
          },
          "taskEvidence": "sample",
          "reviewInventory": {
            "paths": [
              "sample"
            ],
            "source": "git",
            "errors": [
              "sample"
            ]
          },
          "reviewExclusions": [
            {
              "files": [
                "sample"
              ],
              "reason": "sample"
            }
          ],
          "nativeSource": {
            "sourceId": "sample",
            "sourceRevision": "sample",
            "inputRevision": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "attachments": [
              {
                "artifactId": "sample",
                "label": "sample",
                "filename": "sample",
                "mimeType": "sample",
                "sizeBytes": 0
              }
            ]
          },
          "nativeDecisions": {
            "schemaVersion": 1,
            "history": [
              {
                "schemaVersion": 1,
                "stage": "shape",
                "targetId": "sample",
                "decision": {
                  "schemaVersion": 1,
                  "decisionId": "sample",
                  "binding": {
                    "sourceId": "sample",
                    "inputRevision": "sample",
                    "actionId": "sample",
                    "actionRevision": "sample",
                    "authorityId": "sample",
                    "authorityRevision": "sample",
                    "scopeId": "sample",
                    "scopeRevision": "sample"
                  },
                  "judgmentDecisionIds": [
                    "sample"
                  ],
                  "evidence": [
                    {
                      "id": "sample",
                      "revision": "sample"
                    }
                  ],
                  "summary": "sample",
                  "outcome": "act"
                },
                "operationRevision": "sample"
              }
            ],
            "pending": {},
            "spent": {},
            "plannerOutputs": {},
            "attemptChoices": {},
            "attemptedChoices": {}
          },
          "nativeProgress": {
            "schemaVersion": 1,
            "state": "deciding",
            "stage": "sample",
            "targetId": "sample",
            "until": {
              "id": "sample",
              "revision": "sample"
            }
          },
          "nativeWaiting": {
            "schemaVersion": 1,
            "requests": [
              {
                "logicalRequestId": "sample",
                "attempt": {
                  "attempt": 0,
                  "endpointIndex": 0,
                  "dispatched": false,
                  "endpointKind": "hosted",
                  "requestedModel": "sample",
                  "latencyMs": 0,
                  "outcome": "answered",
                  "requestId": "sample",
                  "status": 0
                },
                "elapsedMs": 0,
                "nextDelayMs": 0
              }
            ]
          },
          "durableAdmission": {
            "schemaVersion": 1,
            "key": {
              "workId": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "attemptId": "sample"
            },
            "binding": {
              "sourceId": "sample",
              "inputRevision": "sample",
              "actionId": "sample",
              "actionRevision": "sample",
              "authorityId": "sample",
              "authorityRevision": "sample",
              "scopeId": "sample",
              "scopeRevision": "sample"
            },
            "input": {
              "ask": "sample",
              "sessionId": "sample",
              "origin": "turn",
              "projectRoot": "sample",
              "nativeSource": {
                "sourceId": "sample",
                "sourceRevision": "sample",
                "inputRevision": "sample",
                "criteriaId": "sample",
                "criteriaRevision": "sample",
                "goal": "sample",
                "criteria": [
                  "sample"
                ],
                "attachments": [
                  {
                    "artifactId": "sample",
                    "label": "sample",
                    "filename": "sample",
                    "mimeType": "sample",
                    "sizeBytes": 0
                  }
                ]
              },
              "proposedUnits": [
                {
                  "task": "sample",
                  "template": "sample"
                }
              ],
              "parentAgentId": "sample",
              "budget": {
                "maxTokens": 0,
                "maxCostUsd": 0
              },
              "isolation": "auto",
              "selectedModel": {
                "id": "sample",
                "provider": "sample",
                "registryKey": "sample",
                "displayName": "sample"
              },
              "taskEvidence": "sample"
            },
            "contractId": "sample",
            "ownerAgentId": "sample",
            "payloadRevision": "sample"
          },
          "durableLaunchState": "prepared",
          "inputSnapshot": {
            "version": 1,
            "id": "sample",
            "sourceRoot": "sample",
            "sourceIdentity": "sample",
            "gitIdentity": "sample",
            "ownerHead": "sample",
            "ownerRef": "sample",
            "indexFingerprint": "sample",
            "inputTree": "sample",
            "inputCommit": "sample",
            "capturedAt": 0,
            "dirty": false,
            "exclusions": [
              "sample"
            ],
            "files": [
              {
                "path": "sample",
                "kind": "file",
                "mode": "100644",
                "oid": "sample",
                "identity": "sample",
                "digest": "sample"
              }
            ]
          },
          "id": "sample",
          "schemaVersion": 0,
          "sessionId": "sample",
          "origin": "turn",
          "clientOrigin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "ownerPrincipalId": "sample",
          "sessionCreatedForDispatch": false,
          "ask": "sample",
          "selectedModel": {
            "id": "sample",
            "provider": "sample",
            "registryKey": "sample",
            "displayName": "sample"
          },
          "ownerAgentId": "sample",
          "parentAgentId": "sample",
          "projectRoot": "sample",
          "isolation": "worktree",
          "requestedIsolation": "auto",
          "branch": "sample",
          "worktreePath": "sample",
          "baseBranch": "sample",
          "baseline": {
            "version": 2,
            "head": "sample",
            "dirty": {}
          },
          "sessionMode": false,
          "proposedUnits": [
            {
              "task": "sample",
              "template": "sample"
            }
          ],
          "draftPlan": {
            "goal": "sample",
            "units": [
              {
                "id": "sample",
                "title": "sample",
                "brief": "sample",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0
              }
            ]
          },
          "budget": {
            "maxTokens": 0,
            "maxCostUsd": 0
          },
          "goal": "sample",
          "criteria": [
            {
              "id": "sample",
              "text": "sample",
              "origin": "stated",
              "quote": "sample",
              "serves": [
                "sample"
              ],
              "contribution": {
                "kind": "outcome",
                "reason": "sample",
                "verification": "sample"
              },
              "disposition": "judged",
              "dispositionReason": "sample",
              "status": "unread",
              "readings": [
                {
                  "checkId": "sample",
                  "at": 0,
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act",
                  "severity": "critical",
                  "decisionId": "sample",
                  "severityDecisionId": "sample",
                  "rationale": "sample"
                }
              ]
            }
          ],
          "groups": [
            {
              "id": "sample",
              "title": "sample",
              "goal": "sample",
              "kind": "work",
              "repairs": {
                "scope": "unit",
                "targetId": "sample",
                "criterionIds": [
                  "sample"
                ],
                "conflict": {
                  "branch": "sample",
                  "files": [
                    "sample"
                  ]
                }
              },
              "dependsOn": [
                "sample"
              ],
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "unitIds": [
                "sample"
              ],
              "status": "pending",
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "fixRounds": 0,
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              }
            }
          ],
          "units": [
            {
              "id": "sample",
              "groupId": "sample",
              "title": "sample",
              "goal": "sample",
              "brief": "sample",
              "role": "implement",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0,
              "criteria": [
                {
                  "id": "sample",
                  "text": "sample",
                  "origin": "stated",
                  "quote": "sample",
                  "serves": [
                    "sample"
                  ],
                  "contribution": {
                    "kind": "outcome",
                    "reason": "sample",
                    "verification": "sample"
                  },
                  "disposition": "judged",
                  "dispositionReason": "sample",
                  "status": "unread",
                  "readings": [
                    {
                      "checkId": "sample",
                      "at": 0,
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act",
                      "severity": "critical",
                      "decisionId": "sample",
                      "severityDecisionId": "sample",
                      "rationale": "sample"
                    }
                  ]
                }
              ],
              "status": "pending",
              "agentIds": [
                "sample"
              ],
              "activeAgentId": "sample",
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "checks": [
                {
                  "id": "sample",
                  "at": 0,
                  "trigger": "turn-end",
                  "claims": {
                    "kind": "files_verified",
                    "summary": "sample"
                  },
                  "gates": [
                    {
                      "gate": "sample",
                      "passed": false,
                      "output": "sample",
                      "durationMs": 0,
                      "skipped": false,
                      "outcome": "passed",
                      "required": false,
                      "reason": "sample",
                      "completion": {
                        "kind": "command-exit",
                        "exitCode": 0
                      },
                      "provenance": {
                        "sourceBefore": "sample",
                        "sourceAfter": "sample",
                        "definitionBefore": "sample",
                        "definitionAfter": "sample",
                        "root": "sample",
                        "scope": [
                          "sample"
                        ]
                      },
                      "backend": "bubblewrap"
                    }
                  ],
                  "goal": {
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act"
                  },
                  "quality": {
                    "placeholder": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "tests_weakened": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "breaks_existing": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "out_of_scope": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "hidden_failure": {
                      "verdict": "yes",
                      "outcome": "act"
                    },
                    "unsupported_claims": {
                      "verdict": "yes",
                      "outcome": "act"
                    }
                  },
                  "result": "pass",
                  "problems": [
                    "unmet"
                  ],
                  "qualityProblems": [
                    "placeholder"
                  ],
                  "decisionIds": [
                    "sample"
                  ],
                  "notJudged": "sample",
                  "evidenceDigest": "sample",
                  "reviewedFiles": [
                    {
                      "path": "sample",
                      "sha256": "sample"
                    }
                  ]
                }
              ],
              "nudges": [
                {
                  "id": "sample",
                  "checkId": "sample",
                  "at": 0,
                  "kinds": [
                    "unmet"
                  ],
                  "criterionIds": [
                    "sample"
                  ],
                  "text": "sample",
                  "delivery": "hold",
                  "agentId": "sample",
                  "consumedAt": 0
                }
              ],
              "fixRounds": 0,
              "freshAgents": 0,
              "transportRetries": 0,
              "touchedPaths": [
                "sample"
              ],
              "baseline": {
                "version": 2,
                "head": "sample",
                "dirty": {}
              },
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "answer": "sample",
              "lastOutput": "sample",
              "readEvidence": [
                {
                  "path": "sample",
                  "returnedRanges": [
                    "sample"
                  ],
                  "returnedLines": 0,
                  "returnedContent": "sample",
                  "contentKind": "declared-reference"
                }
              ],
              "commandEvidence": [
                {
                  "agentId": "sample",
                  "callId": "sample",
                  "turn": 0,
                  "callIndex": 0,
                  "command": "sample",
                  "success": false,
                  "head": "sample"
                }
              ],
              "lastReport": {
                "version": 1,
                "summary": "sample",
                "filesCreated": [
                  "sample"
                ],
                "filesModified": [
                  "sample"
                ],
                "filesDeleted": [
                  "sample"
                ],
                "archetype": "engineer",
                "gatheredContext": [
                  "sample"
                ],
                "plannedActions": [
                  "sample"
                ],
                "appliedChanges": [
                  "sample"
                ],
                "decisions": [
                  {
                    "what": "sample",
                    "why": "sample"
                  }
                ],
                "issues": [
                  "sample"
                ],
                "uncertainties": [
                  "sample"
                ]
              },
              "failureReason": "sample",
              "failureKind": "transport",
              "dropped": "sample",
              "heardAt": 0,
              "attemptOf": "sample",
              "attemptIndex": 0,
              "attemptSelection": {
                "engineGroupId": "sample",
                "candidateIds": [
                  "sample"
                ],
                "proposedId": "sample",
                "outcome": "act",
                "reasons": "sample",
                "decisionId": "sample",
                "pickedId": "sample"
              },
              "attemptUnits": [
                {
                  "id": "sample",
                  "groupId": "sample",
                  "title": "sample",
                  "goal": "sample",
                  "brief": "sample",
                  "role": "implement",
                  "dependsOn": [
                    "sample"
                  ],
                  "files": [
                    "sample"
                  ],
                  "attempts": 0,
                  "criteria": [
                    {
                      "id": "sample",
                      "text": "sample",
                      "origin": "stated",
                      "quote": "sample",
                      "serves": [
                        "sample"
                      ],
                      "contribution": {
                        "kind": "outcome",
                        "reason": "sample",
                        "verification": "sample"
                      },
                      "disposition": "judged",
                      "dispositionReason": "sample",
                      "status": "unread",
                      "readings": [
                        {
                          "checkId": "sample",
                          "at": 0,
                          "probabilityUnmet": 0,
                          "verdict": "met",
                          "outcome": "act",
                          "severity": "critical",
                          "decisionId": "sample",
                          "severityDecisionId": "sample",
                          "rationale": "sample"
                        }
                      ]
                    }
                  ],
                  "status": "pending",
                  "agentIds": [
                    "sample"
                  ],
                  "activeAgentId": "sample",
                  "route": {
                    "model": "sample",
                    "provider": "sample",
                    "fallbackModels": [
                      "sample"
                    ],
                    "routing": {
                      "providerSelection": "inherit-current",
                      "providerFailurePolicy": "ordered-fallbacks",
                      "fallbackModels": [
                        "sample"
                      ]
                    },
                    "reasoningEffort": "sample",
                    "reason": "sample"
                  },
                  "checks": [
                    {
                      "id": "sample",
                      "at": 0,
                      "trigger": "turn-end",
                      "claims": {
                        "kind": "files_verified",
                        "summary": "sample"
                      },
                      "gates": [
                        {
                          "gate": "sample",
                          "passed": false,
                          "output": "sample",
                          "durationMs": 0,
                          "skipped": false,
                          "outcome": "passed",
                          "required": false,
                          "reason": "sample",
                          "completion": {
                            "kind": "command-exit",
                            "exitCode": 0
                          },
                          "provenance": {
                            "sourceBefore": "sample",
                            "sourceAfter": "sample",
                            "definitionBefore": "sample",
                            "definitionAfter": "sample",
                            "root": "sample",
                            "scope": [
                              "sample"
                            ]
                          },
                          "backend": "bubblewrap"
                        }
                      ],
                      "goal": {
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act"
                      },
                      "quality": {
                        "placeholder": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "tests_weakened": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "breaks_existing": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "out_of_scope": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "hidden_failure": {
                          "verdict": "yes",
                          "outcome": "act"
                        },
                        "unsupported_claims": {
                          "verdict": "yes",
                          "outcome": "act"
                        }
                      },
                      "result": "pass",
                      "problems": [
                        "unmet"
                      ],
                      "qualityProblems": [
                        "placeholder"
                      ],
                      "decisionIds": [
                        "sample"
                      ],
                      "notJudged": "sample",
                      "evidenceDigest": "sample",
                      "reviewedFiles": [
                        {
                          "path": "sample",
                          "sha256": "sample"
                        }
                      ]
                    }
                  ],
                  "nudges": [
                    {
                      "id": "sample",
                      "checkId": "sample",
                      "at": 0,
                      "kinds": [
                        "unmet"
                      ],
                      "criterionIds": [
                        "sample"
                      ],
                      "text": "sample",
                      "delivery": "hold",
                      "agentId": "sample",
                      "consumedAt": 0
                    }
                  ],
                  "fixRounds": 0,
                  "freshAgents": 0,
                  "transportRetries": 0,
                  "touchedPaths": [
                    "sample"
                  ],
                  "baseline": {
                    "version": 2,
                    "head": "sample",
                    "dirty": {}
                  },
                  "usage": {
                    "inputTokens": 0,
                    "outputTokens": 0,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                    "reasoningTokens": 0,
                    "llmCallCount": 0,
                    "turnCount": 0,
                    "toolCallCount": 0,
                    "costUsd": 0,
                    "costState": "priced",
                    "costSource": "user",
                    "pricingAsOf": "sample"
                  },
                  "answer": "sample",
                  "lastOutput": "sample",
                  "readEvidence": [
                    {
                      "path": "sample",
                      "returnedRanges": [
                        "sample"
                      ],
                      "returnedLines": 0,
                      "returnedContent": "sample",
                      "contentKind": "declared-reference"
                    }
                  ],
                  "commandEvidence": [
                    {
                      "agentId": "sample",
                      "callId": "sample",
                      "turn": 0,
                      "callIndex": 0,
                      "command": "sample",
                      "success": false,
                      "head": "sample"
                    }
                  ],
                  "lastReport": {
                    "version": 1,
                    "summary": "sample",
                    "filesCreated": [
                      "sample"
                    ],
                    "filesModified": [
                      "sample"
                    ],
                    "filesDeleted": [
                      "sample"
                    ],
                    "archetype": "engineer",
                    "gatheredContext": [
                      "sample"
                    ],
                    "plannedActions": [
                      "sample"
                    ],
                    "appliedChanges": [
                      "sample"
                    ],
                    "decisions": [
                      {
                        "what": "sample",
                        "why": "sample"
                      }
                    ],
                    "issues": [
                      "sample"
                    ],
                    "uncertainties": [
                      "sample"
                    ]
                  },
                  "failureReason": "sample",
                  "failureKind": "transport",
                  "dropped": "sample",
                  "heardAt": 0,
                  "attemptOf": "sample",
                  "attemptIndex": 0,
                  "attemptSelection": {
                    "engineGroupId": "sample",
                    "candidateIds": [
                      "sample"
                    ],
                    "proposedId": "sample",
                    "outcome": "act",
                    "reasons": "sample",
                    "decisionId": "sample",
                    "pickedId": "sample"
                  }
                }
              ]
            }
          ],
          "shape": {
            "forbids_delegation": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "requests_parallel_agents": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "forbids_writing": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "asks_for_attempts": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "project_review": {
              "verdict": "yes",
              "probability": 0,
              "outcome": "act"
            },
            "decisionIds": [
              "sample"
            ]
          },
          "status": "queued",
          "statusBeforeOwner": "queued",
          "resumeFrom": "queued",
          "checks": [
            {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "claims": {
                "kind": "files_verified",
                "summary": "sample"
              },
              "gates": [
                {
                  "gate": "sample",
                  "passed": false,
                  "output": "sample",
                  "durationMs": 0,
                  "skipped": false,
                  "outcome": "passed",
                  "required": false,
                  "reason": "sample",
                  "completion": {
                    "kind": "command-exit",
                    "exitCode": 0
                  },
                  "provenance": {
                    "sourceBefore": "sample",
                    "sourceAfter": "sample",
                    "definitionBefore": "sample",
                    "definitionAfter": "sample",
                    "root": "sample",
                    "scope": [
                      "sample"
                    ]
                  },
                  "backend": "bubblewrap"
                }
              ],
              "goal": {
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act"
              },
              "quality": {
                "placeholder": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "tests_weakened": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "breaks_existing": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "out_of_scope": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "hidden_failure": {
                  "verdict": "yes",
                  "outcome": "act"
                },
                "unsupported_claims": {
                  "verdict": "yes",
                  "outcome": "act"
                }
              },
              "result": "pass",
              "problems": [
                "unmet"
              ],
              "qualityProblems": [
                "placeholder"
              ],
              "decisionIds": [
                "sample"
              ],
              "notJudged": "sample",
              "evidenceDigest": "sample",
              "reviewedFiles": [
                {
                  "path": "sample",
                  "sha256": "sample"
                }
              ]
            }
          ],
          "fixRounds": 0,
          "escalations": [
            {
              "id": "sample",
              "at": 0,
              "scope": "plan",
              "targetId": "sample",
              "reason": "plan-unresolved",
              "question": "sample",
              "unmetCriterionIds": [
                "sample"
              ],
              "decisionIds": [
                "sample"
              ],
              "failurePause": true,
              "recheckPending": {
                "summary": "sample"
              },
              "resolvedAt": 0,
              "reply": {
                "text": "sample",
                "reading": "approve",
                "outcome": "act",
                "decisionId": "sample"
              }
            }
          ],
          "decisions": [
            {
              "id": "sample",
              "at": 0,
              "action": "created",
              "targetId": "sample",
              "reason": "sample",
              "decisionIds": [
                "sample"
              ],
              "route": {
                "model": "sample",
                "provider": "sample",
                "fallbackModels": [
                  "sample"
                ],
                "routing": {
                  "providerSelection": "inherit-current",
                  "providerFailurePolicy": "ordered-fallbacks",
                  "fallbackModels": [
                    "sample"
                  ]
                },
                "reasoningEffort": "sample",
                "reason": "sample"
              },
              "record": {
                "kind": "fix-scheduled"
              }
            }
          ],
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "judgmentUsage": {
            "calls": 0,
            "inputTokens": 0,
            "outputTokens": 0
          },
          "plannerAgentIds": [
            "sample"
          ],
          "agentUsage": {},
          "answer": "sample",
          "statusLine": "sample",
          "planningPhase": "sample",
          "commit": {
            "status": "committed",
            "hash": "sample",
            "note": "sample"
          },
          "budgetSetByOwner": false,
          "heldChange": {
            "at": 0,
            "step": "sample",
            "said": "sample"
          },
          "failureKind": "transport",
          "error": "sample",
          "createdAt": 0,
          "completedAt": 0,
          "statusChangedAt": 0
        }
      ]
    }
  },
  "contracts.remove": {
    "input": {
      "contractId": "sample"
    },
    "output": {
      "removed": false
    }
  },
  "contracts.reply": {
    "input": {
      "contractId": "sample",
      "escalationId": "sample",
      "text": "sample"
    },
    "output": {
      "escalationId": "sample",
      "reading": "approve",
      "outcome": "act",
      "action": "approved",
      "nextEscalationId": "sample"
    }
  },
  "contracts.retryUnit": {
    "input": {
      "contractId": "sample",
      "unitId": "sample"
    },
    "output": {
      "outcome": "restarted",
      "reason": "sample"
    }
  },
  "contracts.start": {
    "input": {
      "ask": "sample",
      "sessionId": "sample",
      "workspaceRoot": "sample",
      "isolation": "auto",
      "idempotencyKey": "sample"
    },
    "output": {
      "contract": {
        "originalSource": {
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "conversationContext": [
            {
              "role": "user",
              "content": "sample"
            }
          ],
          "selectedDiffContext": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0,
            "unifiedDiff": "sample",
            "provenance": {
              "kind": "session",
              "sessionId": "sample",
              "baselineCheckpointId": "sample",
              "latestCheckpointId": "sample"
            }
          }
        },
        "taskEvidence": "sample",
        "reviewInventory": {
          "paths": [
            "sample"
          ],
          "source": "git",
          "errors": [
            "sample"
          ]
        },
        "reviewExclusions": [
          {
            "files": [
              "sample"
            ],
            "reason": "sample"
          }
        ],
        "nativeSource": {
          "sourceId": "sample",
          "sourceRevision": "sample",
          "inputRevision": "sample",
          "criteriaId": "sample",
          "criteriaRevision": "sample",
          "goal": "sample",
          "criteria": [
            "sample"
          ],
          "attachments": [
            {
              "artifactId": "sample",
              "label": "sample",
              "filename": "sample",
              "mimeType": "sample",
              "sizeBytes": 0
            }
          ]
        },
        "nativeDecisions": {
          "schemaVersion": 1,
          "history": [
            {
              "schemaVersion": 1,
              "stage": "shape",
              "targetId": "sample",
              "decision": {
                "schemaVersion": 1,
                "decisionId": "sample",
                "binding": {
                  "sourceId": "sample",
                  "inputRevision": "sample",
                  "actionId": "sample",
                  "actionRevision": "sample",
                  "authorityId": "sample",
                  "authorityRevision": "sample",
                  "scopeId": "sample",
                  "scopeRevision": "sample"
                },
                "judgmentDecisionIds": [
                  "sample"
                ],
                "evidence": [
                  {
                    "id": "sample",
                    "revision": "sample"
                  }
                ],
                "summary": "sample",
                "outcome": "act"
              },
              "operationRevision": "sample"
            }
          ],
          "pending": {},
          "spent": {},
          "plannerOutputs": {},
          "attemptChoices": {},
          "attemptedChoices": {}
        },
        "nativeProgress": {
          "schemaVersion": 1,
          "state": "deciding",
          "stage": "sample",
          "targetId": "sample",
          "until": {
            "id": "sample",
            "revision": "sample"
          }
        },
        "nativeWaiting": {
          "schemaVersion": 1,
          "requests": [
            {
              "logicalRequestId": "sample",
              "attempt": {
                "attempt": 0,
                "endpointIndex": 0,
                "dispatched": false,
                "endpointKind": "hosted",
                "requestedModel": "sample",
                "latencyMs": 0,
                "outcome": "answered",
                "requestId": "sample",
                "status": 0
              },
              "elapsedMs": 0,
              "nextDelayMs": 0
            }
          ]
        },
        "durableAdmission": {
          "schemaVersion": 1,
          "key": {
            "workId": "sample",
            "criteriaId": "sample",
            "criteriaRevision": "sample",
            "attemptId": "sample"
          },
          "binding": {
            "sourceId": "sample",
            "inputRevision": "sample",
            "actionId": "sample",
            "actionRevision": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopeId": "sample",
            "scopeRevision": "sample"
          },
          "input": {
            "ask": "sample",
            "sessionId": "sample",
            "origin": "turn",
            "projectRoot": "sample",
            "nativeSource": {
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputRevision": "sample",
              "criteriaId": "sample",
              "criteriaRevision": "sample",
              "goal": "sample",
              "criteria": [
                "sample"
              ],
              "attachments": [
                {
                  "artifactId": "sample",
                  "label": "sample",
                  "filename": "sample",
                  "mimeType": "sample",
                  "sizeBytes": 0
                }
              ]
            },
            "proposedUnits": [
              {
                "task": "sample",
                "template": "sample"
              }
            ],
            "parentAgentId": "sample",
            "budget": {
              "maxTokens": 0,
              "maxCostUsd": 0
            },
            "isolation": "auto",
            "selectedModel": {
              "id": "sample",
              "provider": "sample",
              "registryKey": "sample",
              "displayName": "sample"
            },
            "taskEvidence": "sample"
          },
          "contractId": "sample",
          "ownerAgentId": "sample",
          "payloadRevision": "sample"
        },
        "durableLaunchState": "prepared",
        "inputSnapshot": {
          "version": 1,
          "id": "sample",
          "sourceRoot": "sample",
          "sourceIdentity": "sample",
          "gitIdentity": "sample",
          "ownerHead": "sample",
          "ownerRef": "sample",
          "indexFingerprint": "sample",
          "inputTree": "sample",
          "inputCommit": "sample",
          "capturedAt": 0,
          "dirty": false,
          "exclusions": [
            "sample"
          ],
          "files": [
            {
              "path": "sample",
              "kind": "file",
              "mode": "100644",
              "oid": "sample",
              "identity": "sample",
              "digest": "sample"
            }
          ]
        },
        "id": "sample",
        "schemaVersion": 0,
        "sessionId": "sample",
        "origin": "turn",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "ownerPrincipalId": "sample",
        "sessionCreatedForDispatch": false,
        "ask": "sample",
        "selectedModel": {
          "id": "sample",
          "provider": "sample",
          "registryKey": "sample",
          "displayName": "sample"
        },
        "ownerAgentId": "sample",
        "parentAgentId": "sample",
        "projectRoot": "sample",
        "isolation": "worktree",
        "requestedIsolation": "auto",
        "branch": "sample",
        "worktreePath": "sample",
        "baseBranch": "sample",
        "baseline": {
          "version": 2,
          "head": "sample",
          "dirty": {}
        },
        "sessionMode": false,
        "proposedUnits": [
          {
            "task": "sample",
            "template": "sample"
          }
        ],
        "draftPlan": {
          "goal": "sample",
          "units": [
            {
              "id": "sample",
              "title": "sample",
              "brief": "sample",
              "dependsOn": [
                "sample"
              ],
              "files": [
                "sample"
              ],
              "attempts": 0
            }
          ]
        },
        "budget": {
          "maxTokens": 0,
          "maxCostUsd": 0
        },
        "goal": "sample",
        "criteria": [
          {
            "id": "sample",
            "text": "sample",
            "origin": "stated",
            "quote": "sample",
            "serves": [
              "sample"
            ],
            "contribution": {
              "kind": "outcome",
              "reason": "sample",
              "verification": "sample"
            },
            "disposition": "judged",
            "dispositionReason": "sample",
            "status": "unread",
            "readings": [
              {
                "checkId": "sample",
                "at": 0,
                "probabilityUnmet": 0,
                "verdict": "met",
                "outcome": "act",
                "severity": "critical",
                "decisionId": "sample",
                "severityDecisionId": "sample",
                "rationale": "sample"
              }
            ]
          }
        ],
        "groups": [
          {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "kind": "work",
            "repairs": {
              "scope": "unit",
              "targetId": "sample",
              "criterionIds": [
                "sample"
              ],
              "conflict": {
                "branch": "sample",
                "files": [
                  "sample"
                ]
              }
            },
            "dependsOn": [
              "sample"
            ],
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "unitIds": [
              "sample"
            ],
            "status": "pending",
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "fixRounds": 0,
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            }
          }
        ],
        "units": [
          {
            "id": "sample",
            "groupId": "sample",
            "title": "sample",
            "goal": "sample",
            "brief": "sample",
            "role": "implement",
            "dependsOn": [
              "sample"
            ],
            "files": [
              "sample"
            ],
            "attempts": 0,
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "origin": "stated",
                "quote": "sample",
                "serves": [
                  "sample"
                ],
                "contribution": {
                  "kind": "outcome",
                  "reason": "sample",
                  "verification": "sample"
                },
                "disposition": "judged",
                "dispositionReason": "sample",
                "status": "unread",
                "readings": [
                  {
                    "checkId": "sample",
                    "at": 0,
                    "probabilityUnmet": 0,
                    "verdict": "met",
                    "outcome": "act",
                    "severity": "critical",
                    "decisionId": "sample",
                    "severityDecisionId": "sample",
                    "rationale": "sample"
                  }
                ]
              }
            ],
            "status": "pending",
            "agentIds": [
              "sample"
            ],
            "activeAgentId": "sample",
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "checks": [
              {
                "id": "sample",
                "at": 0,
                "trigger": "turn-end",
                "claims": {
                  "kind": "files_verified",
                  "summary": "sample"
                },
                "gates": [
                  {
                    "gate": "sample",
                    "passed": false,
                    "output": "sample",
                    "durationMs": 0,
                    "skipped": false,
                    "outcome": "passed",
                    "required": false,
                    "reason": "sample",
                    "completion": {
                      "kind": "command-exit",
                      "exitCode": 0
                    },
                    "provenance": {
                      "sourceBefore": "sample",
                      "sourceAfter": "sample",
                      "definitionBefore": "sample",
                      "definitionAfter": "sample",
                      "root": "sample",
                      "scope": [
                        "sample"
                      ]
                    },
                    "backend": "bubblewrap"
                  }
                ],
                "goal": {
                  "probabilityUnmet": 0,
                  "verdict": "met",
                  "outcome": "act"
                },
                "quality": {
                  "placeholder": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "tests_weakened": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "breaks_existing": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "out_of_scope": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "hidden_failure": {
                    "verdict": "yes",
                    "outcome": "act"
                  },
                  "unsupported_claims": {
                    "verdict": "yes",
                    "outcome": "act"
                  }
                },
                "result": "pass",
                "problems": [
                  "unmet"
                ],
                "qualityProblems": [
                  "placeholder"
                ],
                "decisionIds": [
                  "sample"
                ],
                "notJudged": "sample",
                "evidenceDigest": "sample",
                "reviewedFiles": [
                  {
                    "path": "sample",
                    "sha256": "sample"
                  }
                ]
              }
            ],
            "nudges": [
              {
                "id": "sample",
                "checkId": "sample",
                "at": 0,
                "kinds": [
                  "unmet"
                ],
                "criterionIds": [
                  "sample"
                ],
                "text": "sample",
                "delivery": "hold",
                "agentId": "sample",
                "consumedAt": 0
              }
            ],
            "fixRounds": 0,
            "freshAgents": 0,
            "transportRetries": 0,
            "touchedPaths": [
              "sample"
            ],
            "baseline": {
              "version": 2,
              "head": "sample",
              "dirty": {}
            },
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "answer": "sample",
            "lastOutput": "sample",
            "readEvidence": [
              {
                "path": "sample",
                "returnedRanges": [
                  "sample"
                ],
                "returnedLines": 0,
                "returnedContent": "sample",
                "contentKind": "declared-reference"
              }
            ],
            "commandEvidence": [
              {
                "agentId": "sample",
                "callId": "sample",
                "turn": 0,
                "callIndex": 0,
                "command": "sample",
                "success": false,
                "head": "sample"
              }
            ],
            "lastReport": {
              "version": 1,
              "summary": "sample",
              "filesCreated": [
                "sample"
              ],
              "filesModified": [
                "sample"
              ],
              "filesDeleted": [
                "sample"
              ],
              "archetype": "engineer",
              "gatheredContext": [
                "sample"
              ],
              "plannedActions": [
                "sample"
              ],
              "appliedChanges": [
                "sample"
              ],
              "decisions": [
                {
                  "what": "sample",
                  "why": "sample"
                }
              ],
              "issues": [
                "sample"
              ],
              "uncertainties": [
                "sample"
              ]
            },
            "failureReason": "sample",
            "failureKind": "transport",
            "dropped": "sample",
            "heardAt": 0,
            "attemptOf": "sample",
            "attemptIndex": 0,
            "attemptSelection": {
              "engineGroupId": "sample",
              "candidateIds": [
                "sample"
              ],
              "proposedId": "sample",
              "outcome": "act",
              "reasons": "sample",
              "decisionId": "sample",
              "pickedId": "sample"
            },
            "attemptUnits": [
              {
                "id": "sample",
                "groupId": "sample",
                "title": "sample",
                "goal": "sample",
                "brief": "sample",
                "role": "implement",
                "dependsOn": [
                  "sample"
                ],
                "files": [
                  "sample"
                ],
                "attempts": 0,
                "criteria": [
                  {
                    "id": "sample",
                    "text": "sample",
                    "origin": "stated",
                    "quote": "sample",
                    "serves": [
                      "sample"
                    ],
                    "contribution": {
                      "kind": "outcome",
                      "reason": "sample",
                      "verification": "sample"
                    },
                    "disposition": "judged",
                    "dispositionReason": "sample",
                    "status": "unread",
                    "readings": [
                      {
                        "checkId": "sample",
                        "at": 0,
                        "probabilityUnmet": 0,
                        "verdict": "met",
                        "outcome": "act",
                        "severity": "critical",
                        "decisionId": "sample",
                        "severityDecisionId": "sample",
                        "rationale": "sample"
                      }
                    ]
                  }
                ],
                "status": "pending",
                "agentIds": [
                  "sample"
                ],
                "activeAgentId": "sample",
                "route": {
                  "model": "sample",
                  "provider": "sample",
                  "fallbackModels": [
                    "sample"
                  ],
                  "routing": {
                    "providerSelection": "inherit-current",
                    "providerFailurePolicy": "ordered-fallbacks",
                    "fallbackModels": [
                      "sample"
                    ]
                  },
                  "reasoningEffort": "sample",
                  "reason": "sample"
                },
                "checks": [
                  {
                    "id": "sample",
                    "at": 0,
                    "trigger": "turn-end",
                    "claims": {
                      "kind": "files_verified",
                      "summary": "sample"
                    },
                    "gates": [
                      {
                        "gate": "sample",
                        "passed": false,
                        "output": "sample",
                        "durationMs": 0,
                        "skipped": false,
                        "outcome": "passed",
                        "required": false,
                        "reason": "sample",
                        "completion": {
                          "kind": "command-exit",
                          "exitCode": 0
                        },
                        "provenance": {
                          "sourceBefore": "sample",
                          "sourceAfter": "sample",
                          "definitionBefore": "sample",
                          "definitionAfter": "sample",
                          "root": "sample",
                          "scope": [
                            "sample"
                          ]
                        },
                        "backend": "bubblewrap"
                      }
                    ],
                    "goal": {
                      "probabilityUnmet": 0,
                      "verdict": "met",
                      "outcome": "act"
                    },
                    "quality": {
                      "placeholder": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "tests_weakened": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "breaks_existing": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "out_of_scope": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "hidden_failure": {
                        "verdict": "yes",
                        "outcome": "act"
                      },
                      "unsupported_claims": {
                        "verdict": "yes",
                        "outcome": "act"
                      }
                    },
                    "result": "pass",
                    "problems": [
                      "unmet"
                    ],
                    "qualityProblems": [
                      "placeholder"
                    ],
                    "decisionIds": [
                      "sample"
                    ],
                    "notJudged": "sample",
                    "evidenceDigest": "sample",
                    "reviewedFiles": [
                      {
                        "path": "sample",
                        "sha256": "sample"
                      }
                    ]
                  }
                ],
                "nudges": [
                  {
                    "id": "sample",
                    "checkId": "sample",
                    "at": 0,
                    "kinds": [
                      "unmet"
                    ],
                    "criterionIds": [
                      "sample"
                    ],
                    "text": "sample",
                    "delivery": "hold",
                    "agentId": "sample",
                    "consumedAt": 0
                  }
                ],
                "fixRounds": 0,
                "freshAgents": 0,
                "transportRetries": 0,
                "touchedPaths": [
                  "sample"
                ],
                "baseline": {
                  "version": 2,
                  "head": "sample",
                  "dirty": {}
                },
                "usage": {
                  "inputTokens": 0,
                  "outputTokens": 0,
                  "cacheReadTokens": 0,
                  "cacheWriteTokens": 0,
                  "reasoningTokens": 0,
                  "llmCallCount": 0,
                  "turnCount": 0,
                  "toolCallCount": 0,
                  "costUsd": 0,
                  "costState": "priced",
                  "costSource": "user",
                  "pricingAsOf": "sample"
                },
                "answer": "sample",
                "lastOutput": "sample",
                "readEvidence": [
                  {
                    "path": "sample",
                    "returnedRanges": [
                      "sample"
                    ],
                    "returnedLines": 0,
                    "returnedContent": "sample",
                    "contentKind": "declared-reference"
                  }
                ],
                "commandEvidence": [
                  {
                    "agentId": "sample",
                    "callId": "sample",
                    "turn": 0,
                    "callIndex": 0,
                    "command": "sample",
                    "success": false,
                    "head": "sample"
                  }
                ],
                "lastReport": {
                  "version": 1,
                  "summary": "sample",
                  "filesCreated": [
                    "sample"
                  ],
                  "filesModified": [
                    "sample"
                  ],
                  "filesDeleted": [
                    "sample"
                  ],
                  "archetype": "engineer",
                  "gatheredContext": [
                    "sample"
                  ],
                  "plannedActions": [
                    "sample"
                  ],
                  "appliedChanges": [
                    "sample"
                  ],
                  "decisions": [
                    {
                      "what": "sample",
                      "why": "sample"
                    }
                  ],
                  "issues": [
                    "sample"
                  ],
                  "uncertainties": [
                    "sample"
                  ]
                },
                "failureReason": "sample",
                "failureKind": "transport",
                "dropped": "sample",
                "heardAt": 0,
                "attemptOf": "sample",
                "attemptIndex": 0,
                "attemptSelection": {
                  "engineGroupId": "sample",
                  "candidateIds": [
                    "sample"
                  ],
                  "proposedId": "sample",
                  "outcome": "act",
                  "reasons": "sample",
                  "decisionId": "sample",
                  "pickedId": "sample"
                }
              }
            ]
          }
        ],
        "shape": {
          "forbids_delegation": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "requests_parallel_agents": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "forbids_writing": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "asks_for_attempts": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "project_review": {
            "verdict": "yes",
            "probability": 0,
            "outcome": "act"
          },
          "decisionIds": [
            "sample"
          ]
        },
        "status": "queued",
        "statusBeforeOwner": "queued",
        "resumeFrom": "queued",
        "checks": [
          {
            "id": "sample",
            "at": 0,
            "trigger": "turn-end",
            "claims": {
              "kind": "files_verified",
              "summary": "sample"
            },
            "gates": [
              {
                "gate": "sample",
                "passed": false,
                "output": "sample",
                "durationMs": 0,
                "skipped": false,
                "outcome": "passed",
                "required": false,
                "reason": "sample",
                "completion": {
                  "kind": "command-exit",
                  "exitCode": 0
                },
                "provenance": {
                  "sourceBefore": "sample",
                  "sourceAfter": "sample",
                  "definitionBefore": "sample",
                  "definitionAfter": "sample",
                  "root": "sample",
                  "scope": [
                    "sample"
                  ]
                },
                "backend": "bubblewrap"
              }
            ],
            "goal": {
              "probabilityUnmet": 0,
              "verdict": "met",
              "outcome": "act"
            },
            "quality": {
              "placeholder": {
                "verdict": "yes",
                "outcome": "act"
              },
              "tests_weakened": {
                "verdict": "yes",
                "outcome": "act"
              },
              "breaks_existing": {
                "verdict": "yes",
                "outcome": "act"
              },
              "out_of_scope": {
                "verdict": "yes",
                "outcome": "act"
              },
              "hidden_failure": {
                "verdict": "yes",
                "outcome": "act"
              },
              "unsupported_claims": {
                "verdict": "yes",
                "outcome": "act"
              }
            },
            "result": "pass",
            "problems": [
              "unmet"
            ],
            "qualityProblems": [
              "placeholder"
            ],
            "decisionIds": [
              "sample"
            ],
            "notJudged": "sample",
            "evidenceDigest": "sample",
            "reviewedFiles": [
              {
                "path": "sample",
                "sha256": "sample"
              }
            ]
          }
        ],
        "fixRounds": 0,
        "escalations": [
          {
            "id": "sample",
            "at": 0,
            "scope": "plan",
            "targetId": "sample",
            "reason": "plan-unresolved",
            "question": "sample",
            "unmetCriterionIds": [
              "sample"
            ],
            "decisionIds": [
              "sample"
            ],
            "failurePause": true,
            "recheckPending": {
              "summary": "sample"
            },
            "resolvedAt": 0,
            "reply": {
              "text": "sample",
              "reading": "approve",
              "outcome": "act",
              "decisionId": "sample"
            }
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "at": 0,
            "action": "created",
            "targetId": "sample",
            "reason": "sample",
            "decisionIds": [
              "sample"
            ],
            "route": {
              "model": "sample",
              "provider": "sample",
              "fallbackModels": [
                "sample"
              ],
              "routing": {
                "providerSelection": "inherit-current",
                "providerFailurePolicy": "ordered-fallbacks",
                "fallbackModels": [
                  "sample"
                ]
              },
              "reasoningEffort": "sample",
              "reason": "sample"
            },
            "record": {
              "kind": "fix-scheduled"
            }
          }
        ],
        "usage": {
          "inputTokens": 0,
          "outputTokens": 0,
          "cacheReadTokens": 0,
          "cacheWriteTokens": 0,
          "reasoningTokens": 0,
          "llmCallCount": 0,
          "turnCount": 0,
          "toolCallCount": 0,
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample"
        },
        "judgmentUsage": {
          "calls": 0,
          "inputTokens": 0,
          "outputTokens": 0
        },
        "plannerAgentIds": [
          "sample"
        ],
        "agentUsage": {},
        "answer": "sample",
        "statusLine": "sample",
        "planningPhase": "sample",
        "commit": {
          "status": "committed",
          "hash": "sample",
          "note": "sample"
        },
        "budgetSetByOwner": false,
        "heldChange": {
          "at": 0,
          "step": "sample",
          "said": "sample"
        },
        "failureKind": "transport",
        "error": "sample",
        "createdAt": 0,
        "completedAt": 0,
        "statusChangedAt": 0
      },
      "ownerAgentId": "sample",
      "replayed": false
    }
  },
  "contracts.status": {
    "input": {
      "contractId": "sample",
      "ifRevision": "sample"
    },
    "output": {
      "id": "sample",
      "sessionId": "sample",
      "ownerAgentId": "sample",
      "origin": "turn",
      "ask": "sample",
      "goal": "sample",
      "status": "queued",
      "statusLine": "sample",
      "failureKind": "transport",
      "error": "sample",
      "groupCount": 0,
      "unitCount": 0,
      "unitsPassed": 0,
      "unitsFailed": 0,
      "openEscalationIds": [
        "sample"
      ],
      "openEscalation": {
        "id": "sample",
        "at": 0,
        "question": "sample"
      },
      "usage": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "reasoningTokens": 0,
        "llmCallCount": 0,
        "turnCount": 0,
        "toolCallCount": 0,
        "costUsd": 0,
        "costState": "priced",
        "costSource": "user",
        "pricingAsOf": "sample"
      },
      "createdAt": 0,
      "completedAt": 0,
      "updatedAt": 0,
      "held": {
        "code": "input-unavailable",
        "reason": "sample",
        "at": 0
      },
      "revision": "sample"
    }
  },
  "contracts.summaries": {
    "input": {
      "sessionId": "sample",
      "includeTerminal": false
    },
    "output": {
      "contracts": [
        {
          "id": "sample",
          "sessionId": "sample",
          "ownerAgentId": "sample",
          "origin": "turn",
          "ask": "sample",
          "goal": "sample",
          "status": "queued",
          "statusLine": "sample",
          "failureKind": "transport",
          "error": "sample",
          "groupCount": 0,
          "unitCount": 0,
          "unitsPassed": 0,
          "unitsFailed": 0,
          "openEscalationIds": [
            "sample"
          ],
          "openEscalation": {
            "id": "sample",
            "at": 0,
            "question": "sample"
          },
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0,
            "costUsd": 0,
            "costState": "priced",
            "costSource": "user",
            "pricingAsOf": "sample"
          },
          "createdAt": 0,
          "completedAt": 0,
          "updatedAt": 0,
          "held": {
            "code": "input-unavailable",
            "reason": "sample",
            "at": 0
          },
          "revision": "sample"
        }
      ]
    }
  },
  "control.auth.current": {
    "input": {},
    "output": {
      "authenticated": false,
      "authMode": "anonymous",
      "tokenPresent": false,
      "authorizationHeaderPresent": false,
      "sessionCookiePresent": false,
      "principalId": "sample",
      "principalKind": "user",
      "credential": "local",
      "admin": false,
      "scopes": [
        "sample"
      ],
      "roles": [
        "sample"
      ],
      "expiresAt": 0,
      "ownerHimself": false
    }
  },
  "control.auth.login": {
    "input": {
      "username": "sample",
      "password": "sample",
      "newPassword": "sample"
    },
    "output": {
      "authenticated": false,
      "token": "sample",
      "username": "sample",
      "expiresAt": 0
    }
  },
  "control.auth.logout": {
    "input": {},
    "output": {
      "revoked": false
    }
  },
  "control.clients.list": {
    "input": {},
    "output": {
      "clients": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "connectedAt": 0,
          "lastSeenAt": 0,
          "userId": "sample"
        }
      ]
    }
  },
  "control.contract": {
    "input": {},
    "output": {
      "contract": {
        "version": 0,
        "product": {
          "id": "sample",
          "surface": "sample",
          "version": "sample"
        },
        "auth": {
          "modes": [
            "sample"
          ],
          "login": {
            "method": "sample",
            "path": "sample",
            "requestSchema": {
              "username": "sample",
              "password": "sample",
              "newPassword": "sample"
            },
            "responseSchema": {
              "authenticated": false,
              "token": "sample",
              "username": "sample",
              "expiresAt": 0
            }
          },
          "current": {
            "method": "sample",
            "path": "sample",
            "aliasPaths": [
              "sample"
            ],
            "responseSchema": {
              "authenticated": false,
              "authMode": "anonymous",
              "tokenPresent": false,
              "authorizationHeaderPresent": false,
              "sessionCookiePresent": false,
              "principalId": "sample",
              "principalKind": "user",
              "credential": "local",
              "admin": false,
              "scopes": [
                "sample"
              ],
              "roles": [
                "sample"
              ],
              "expiresAt": 0,
              "ownerHimself": false
            }
          },
          "sessionCookie": {
            "name": "sample",
            "httpOnly": false,
            "sameSite": "sample",
            "path": "sample"
          },
          "bearer": {
            "header": "sample",
            "queryParameters": [
              "sample"
            ]
          }
        },
        "transports": {
          "http": {
            "statusPath": "sample",
            "methodsPath": "sample",
            "eventsCatalogPath": "sample"
          },
          "sse": {
            "path": "sample",
            "query": {
              "domains": "sample"
            }
          },
          "websocket": {
            "path": "sample",
            "clientFrames": [
              {
                "type": "sample",
                "fields": [
                  "sample"
                ]
              }
            ],
            "serverFrames": [
              {
                "type": "sample",
                "fields": [
                  "sample"
                ]
              }
            ]
          }
        },
        "operator": {
          "methods": [
            {
              "id": "sample",
              "title": "sample",
              "description": "sample",
              "category": "sample",
              "source": "sample",
              "access": "sample",
              "transport": [
                "sample"
              ],
              "scopes": [
                "sample"
              ],
              "http": {
                "method": "sample",
                "path": "sample"
              },
              "events": [
                "sample"
              ],
              "inputSchema": {},
              "outputSchema": {},
              "pluginId": "sample",
              "dangerous": false,
              "effects": [
                "sample"
              ],
              "effect": "read",
              "ownerOnly": false,
              "modelRefused": false,
              "confirmation": "confirm",
              "irreversible": false,
              "changesContract": false,
              "recipients": [
                "sample"
              ],
              "invokable": false,
              "workFolders": [
                "sample"
              ],
              "notWorkFolders": {},
              "daemonFiles": [
                "sample"
              ],
              "notDaemonFiles": {},
              "risk": "none",
              "replay": {
                "in": "sample",
                "name": "sample",
                "behavior": "sample"
              },
              "repeat": "safe",
              "errorCodes": [
                {
                  "code": "sample",
                  "status": 0,
                  "meaning": "sample"
                }
              ],
              "metadata": {}
            }
          ],
          "events": [
            {
              "id": "sample",
              "title": "sample",
              "description": "sample",
              "category": "sample",
              "source": "sample",
              "transport": [
                "sample"
              ],
              "scopes": [
                "sample"
              ],
              "domains": [
                "sample"
              ],
              "wireEvents": [
                "sample"
              ],
              "outputSchema": {},
              "pluginId": "sample",
              "metadata": {}
            }
          ],
          "schemaCoverage": {
            "methods": 0,
            "typedInputs": 0,
            "genericInputs": 0,
            "typedOutputs": 0,
            "genericOutputs": 0
          },
          "eventCoverage": {
            "events": 0,
            "withDomains": 0,
            "withWireEvents": 0
          },
          "validationCoverage": {
            "methods": 0,
            "validated": 0,
            "skippedGeneric": 0,
            "skippedUntyped": 0
          }
        },
        "peer": {
          "contractPath": "sample",
          "relationship": "sample"
        }
      }
    }
  },
  "control.events.catalog": {
    "input": {
      "category": "sample",
      "domain": "sample"
    },
    "output": {
      "events": [
        {
          "id": "sample",
          "title": "sample",
          "description": "sample",
          "category": "sample",
          "source": "sample",
          "transport": [
            "sample"
          ],
          "scopes": [
            "sample"
          ],
          "domains": [
            "sample"
          ],
          "wireEvents": [
            "sample"
          ],
          "outputSchema": {},
          "pluginId": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "control.events.stream": {
    "input": {
      "domains": "sample"
    },
    "output": {
      "contentType": "sample",
      "mode": "sample"
    }
  },
  "control.messages.list": {
    "input": {},
    "output": {
      "messages": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "title": "sample",
          "body": "sample",
          "level": "info",
          "routeId": "sample",
          "surfaceId": "sample",
          "clientId": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "contentPath": "sample",
              "contentUrl": "sample",
              "dataBase64": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "control.methods.get": {
    "input": {
      "methodId": "sample"
    },
    "output": {
      "method": {
        "id": "sample",
        "title": "sample",
        "description": "sample",
        "category": "sample",
        "source": "sample",
        "access": "sample",
        "transport": [
          "sample"
        ],
        "scopes": [
          "sample"
        ],
        "http": {
          "method": "sample",
          "path": "sample"
        },
        "events": [
          "sample"
        ],
        "inputSchema": {},
        "outputSchema": {},
        "pluginId": "sample",
        "dangerous": false,
        "effects": [
          "sample"
        ],
        "effect": "read",
        "ownerOnly": false,
        "modelRefused": false,
        "confirmation": "confirm",
        "irreversible": false,
        "changesContract": false,
        "recipients": [
          "sample"
        ],
        "invokable": false,
        "workFolders": [
          "sample"
        ],
        "notWorkFolders": {},
        "daemonFiles": [
          "sample"
        ],
        "notDaemonFiles": {},
        "risk": "none",
        "replay": {
          "in": "sample",
          "name": "sample",
          "behavior": "sample"
        },
        "repeat": "safe",
        "errorCodes": [
          {
            "code": "sample",
            "status": 0,
            "meaning": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "control.methods.list": {
    "input": {
      "category": "sample",
      "source": "sample"
    },
    "output": {
      "methods": [
        {
          "id": "sample",
          "title": "sample",
          "description": "sample",
          "category": "sample",
          "source": "sample",
          "access": "sample",
          "transport": [
            "sample"
          ],
          "scopes": [
            "sample"
          ],
          "http": {
            "method": "sample",
            "path": "sample"
          },
          "events": [
            "sample"
          ],
          "inputSchema": {},
          "outputSchema": {},
          "pluginId": "sample",
          "dangerous": false,
          "effects": [
            "sample"
          ],
          "effect": "read",
          "ownerOnly": false,
          "modelRefused": false,
          "confirmation": "confirm",
          "irreversible": false,
          "changesContract": false,
          "recipients": [
            "sample"
          ],
          "invokable": false,
          "workFolders": [
            "sample"
          ],
          "notWorkFolders": {},
          "daemonFiles": [
            "sample"
          ],
          "notDaemonFiles": {},
          "risk": "none",
          "replay": {
            "in": "sample",
            "name": "sample",
            "behavior": "sample"
          },
          "repeat": "safe",
          "errorCodes": [
            {
              "code": "sample",
              "status": 0,
              "meaning": "sample"
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "control.snapshot": {
    "input": {},
    "output": {
      "server": {
        "enabled": false,
        "host": "sample",
        "port": 0,
        "baseUrl": "sample",
        "streamingMode": "sse",
        "sessionTtlMs": 0
      },
      "totals": {
        "clients": 0,
        "activeClients": 0,
        "surfaceMessages": 0,
        "recentEvents": 0,
        "requests": 0,
        "errors": 0
      },
      "clients": [
        {
          "id": "sample",
          "surface": "sample",
          "label": "sample",
          "connectedAt": 0,
          "lastSeenAt": 0,
          "userId": "sample"
        }
      ],
      "messages": [
        {
          "id": "sample",
          "surface": "sample",
          "createdAt": 0,
          "title": "sample",
          "body": "sample",
          "level": "info",
          "routeId": "sample",
          "surfaceId": "sample",
          "clientId": "sample",
          "attachments": [
            {
              "id": "sample",
              "artifactId": "sample",
              "kind": "sample",
              "mimeType": "sample",
              "filename": "sample",
              "sizeBytes": 0,
              "sha256": "sample",
              "createdAt": 0,
              "expiresAt": 0,
              "sourceUri": "sample",
              "acquisitionMode": "sample",
              "fetchMode": "sample",
              "contentPath": "sample",
              "contentUrl": "sample",
              "dataBase64": "sample",
              "label": "sample",
              "metadata": {}
            }
          ],
          "metadata": {}
        }
      ],
      "recentEvents": [
        {
          "id": "sample",
          "event": "sample",
          "createdAt": 0,
          "payload": "sample"
        }
      ]
    }
  },
  "control.status": {
    "input": {
      "receipts": "peek",
      "ids": "sample"
    },
    "output": {
      "status": "sample",
      "version": "sample",
      "buildVersion": "sample",
      "platformVersion": "sample",
      "cluster": "sample",
      "receipts": [
        {
          "id": "sample",
          "text": "sample",
          "at": 0
        }
      ]
    }
  },
  "control.web": {
    "input": {
      "approval": "sample",
      "session": "sample"
    },
    "output": {
      "html": "sample"
    }
  },
  "relay.codes.list": {
    "input": {},
    "output": {
      "codes": [
        {
          "id": "sample",
          "name": "sample",
          "createdAt": 0,
          "lastSeenAt": 0
        }
      ]
    }
  },
  "relay.codes.revoke": {
    "input": {
      "id": "sample"
    },
    "output": {
      "id": "sample",
      "revoked": false,
      "closedConnections": 0
    }
  },
  "relay.pairing.mint": {
    "input": {
      "name": "sample",
      "turnOn": false,
      "url": "sample"
    },
    "output": {
      "pairing": {
        "protocol": 0,
        "relayUrl": "sample",
        "rid": "sample",
        "daemonPublicKey": "sample",
        "code": "sample",
        "label": "sample"
      },
      "status": "disabled",
      "words": "sample",
      "codeId": "sample",
      "codeName": "sample"
    }
  },
  "relay.reachability.get": {
    "input": {},
    "output": {
      "status": "disabled",
      "configured": false,
      "words": "sample",
      "relayUrl": "sample",
      "rendezvousId": "sample",
      "refusal": {
        "code": "sample",
        "message": "sample",
        "state": "sample",
        "next": [
          "sample"
        ],
        "retryable": false
      }
    }
  },
  "update.check": {
    "input": {},
    "output": {
      "armed": false,
      "offReason": "sample",
      "currentVersion": "sample",
      "releasesUrl": "sample",
      "checkIntervalMs": 0,
      "firstCheckDelayMs": 0,
      "failedCheckCount": 0,
      "lastCheckFailure": "sample",
      "pendingVersion": "sample",
      "installing": {
        "version": "sample",
        "since": 0,
        "receivedBytes": 0,
        "file": "sample",
        "fileReceivedBytes": 0,
        "fileTotalBytes": 0,
        "fileNumber": 0,
        "fileCount": 0
      },
      "pendingSince": 0,
      "pendingBlockedBy": [
        "sample"
      ],
      "rejectedVersion": "sample",
      "recoveryRequired": true,
      "transactionRecovery": {
        "operation": "update",
        "phase": "claim",
        "committed": false,
        "recoveryRequired": false,
        "targets": [
          "sample"
        ],
        "recoveryPaths": [
          "sample"
        ],
        "recoveryErrors": [
          "sample"
        ]
      },
      "check": "ran"
    }
  },
  "update.status": {
    "input": {},
    "output": {
      "armed": false,
      "offReason": "sample",
      "currentVersion": "sample",
      "releasesUrl": "sample",
      "checkIntervalMs": 0,
      "firstCheckDelayMs": 0,
      "failedCheckCount": 0,
      "lastCheckFailure": "sample",
      "pendingVersion": "sample",
      "installing": {
        "version": "sample",
        "since": 0,
        "receivedBytes": 0,
        "file": "sample",
        "fileReceivedBytes": 0,
        "fileTotalBytes": 0,
        "fileNumber": 0,
        "fileCount": 0
      },
      "pendingSince": 0,
      "pendingBlockedBy": [
        "sample"
      ],
      "rejectedVersion": "sample",
      "recoveryRequired": true,
      "transactionRecovery": {
        "operation": "update",
        "phase": "claim",
        "committed": false,
        "recoveryRequired": false,
        "targets": [
          "sample"
        ],
        "recoveryPaths": [
          "sample"
        ],
        "recoveryErrors": [
          "sample"
        ]
      }
    }
  },
  "cost.attribution.get": {
    "input": {
      "window": "24h",
      "dimension": "agent"
    },
    "output": {
      "window": "24h",
      "windowStartMs": 0,
      "dimension": "agent",
      "totalCostUsd": 0,
      "costState": "priced",
      "costSource": "user",
      "pricingAsOf": "sample",
      "pricedRecordCount": 0,
      "unpricedRecordCount": 0,
      "tokens": {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0
      },
      "rows": [
        {
          "key": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "pricedRecordCount": 0,
          "unpricedRecordCount": 0,
          "tokens": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0
          },
          "models": [
            {
              "key": "sample",
              "priced": false
            }
          ]
        }
      ]
    }
  },
  "deliveries.get": {
    "input": {
      "deliveryId": "sample"
    },
    "output": {
      "delivery": {
        "id": "sample",
        "runId": "sample",
        "jobId": "sample",
        "target": {
          "kind": "none",
          "surfaceKind": "tui",
          "address": "sample",
          "routeId": "sample",
          "label": "sample"
        },
        "status": "pending",
        "startedAt": 0,
        "endedAt": 0,
        "error": "sample",
        "responseId": "sample"
      }
    }
  },
  "deliveries.list": {
    "input": {},
    "output": {
      "totals": {
        "queued": 0,
        "started": 0,
        "succeeded": 0,
        "failed": 0,
        "deadLettered": 0
      },
      "attempts": [
        {
          "id": "sample",
          "runId": "sample",
          "jobId": "sample",
          "target": {
            "kind": "none",
            "surfaceKind": "tui",
            "address": "sample",
            "routeId": "sample",
            "label": "sample"
          },
          "status": "pending",
          "startedAt": 0,
          "endedAt": 0,
          "error": "sample",
          "responseId": "sample"
        }
      ]
    }
  },
  "notifications.deadLetters.list": {
    "input": {
      "channel": "sample"
    },
    "output": {
      "entries": [
        {
          "id": "sample",
          "channel": "sample",
          "event": "sample",
          "summary": "sample",
          "createdAt": 0,
          "deadAt": 0,
          "attempts": 0,
          "finalError": "sample",
          "failureClass": "retryable",
          "status": 0
        }
      ],
      "total": 0
    }
  },
  "notifications.deadLetters.replay": {
    "input": {
      "ids": [
        "sample"
      ],
      "toCurrent": false
    },
    "output": {
      "results": [
        {
          "id": "sample",
          "outcome": "delivered",
          "reason": "sample",
          "changes": [
            {
              "field": "sample",
              "was": "sample",
              "now": "sample"
            }
          ]
        }
      ],
      "delivered": 0,
      "retrying": 0,
      "failed": 0,
      "notFound": 0,
      "destinationChanged": 0
    }
  },
  "notifications.send": {
    "input": {
      "kind": "turn",
      "facts": {},
      "text": "sample",
      "event": "sample",
      "program": "tui"
    },
    "output": {
      "attempted": 0,
      "delivered": 0,
      "failed": 0,
      "textSent": false,
      "results": [
        {
          "ok": false,
          "error": "sample",
          "status": 0,
          "outcome": "sample"
        }
      ],
      "chat": {
        "attempted": 0,
        "failed": 0
      }
    }
  },
  "email.attachment.get": {
    "input": {
      "uid": 0,
      "index": 0,
      "uidValidity": 0
    },
    "output": {
      "filename": "sample",
      "contentType": "sample",
      "sizeBytes": 0,
      "contentBase64": "sample"
    }
  },
  "email.draft.create": {
    "input": {
      "to": "sample",
      "subject": "sample",
      "body": "sample",
      "inReplyTo": "sample",
      "references": "sample"
    },
    "output": {
      "draftId": "sample",
      "uid": 0,
      "uidValidity": 0,
      "mailbox": "sample"
    }
  },
  "email.draft.update": {
    "input": {
      "uid": 0,
      "uidValidity": 0,
      "to": "sample",
      "subject": "sample",
      "body": "sample",
      "inReplyTo": "sample",
      "references": "sample"
    },
    "output": {
      "draftId": "sample",
      "uid": 0,
      "uidValidity": 0,
      "mailbox": "sample",
      "replaced": 0
    }
  },
  "email.drafts.list": {
    "input": {
      "limit": 0,
      "before": 0
    },
    "output": {
      "drafts": [
        {
          "uid": 0,
          "to": "sample",
          "subject": "sample",
          "date": "sample",
          "inReplyTo": "sample",
          "body": "sample"
        }
      ],
      "total": 0,
      "mailbox": "sample",
      "uidValidity": 0
    }
  },
  "email.expectation.cancel": {
    "input": {
      "id": "sample"
    },
    "output": {
      "cancelled": false,
      "expectation": {
        "id": "sample",
        "kind": "sample",
        "serviceDomain": "sample",
        "recipientAddress": "sample",
        "purpose": "sample",
        "openedAt": "sample",
        "expiresAt": "sample",
        "authority": "sample",
        "remainingMs": 0
      }
    }
  },
  "email.expectation.list": {
    "input": {},
    "output": {
      "expectations": [
        {
          "id": "sample",
          "kind": "sample",
          "serviceDomain": "sample",
          "recipientAddress": "sample",
          "purpose": "sample",
          "openedAt": "sample",
          "expiresAt": "sample",
          "authority": "sample",
          "remainingMs": 0
        }
      ],
      "total": 0
    }
  },
  "email.expectation.open": {
    "input": {
      "serviceDomain": "sample",
      "recipientAddress": "sample",
      "purpose": "sample",
      "windowMs": 0,
      "kind": "sample"
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "serviceDomain": "sample",
      "recipientAddress": "sample",
      "purpose": "sample",
      "openedAt": "sample",
      "expiresAt": "sample",
      "authority": "sample",
      "remainingMs": 0,
      "watching": {
        "running": false,
        "reason": "sample"
      }
    }
  },
  "email.expectation.wait": {
    "input": {
      "id": "sample",
      "timeoutMs": 0
    },
    "output": {
      "state": "waiting",
      "id": "sample",
      "replacedBy": "sample",
      "expectation": {
        "id": "sample",
        "kind": "sample",
        "serviceDomain": "sample",
        "recipientAddress": "sample",
        "purpose": "sample",
        "openedAt": "sample",
        "expiresAt": "sample",
        "authority": "sample",
        "remainingMs": 0
      },
      "arrivals": [
        {
          "messageId": "sample",
          "at": "sample",
          "reason": "sample"
        }
      ],
      "messageId": "sample",
      "at": "sample",
      "token": {
        "kind": "link",
        "url": "sample",
        "linkHost": "sample",
        "code": "sample"
      },
      "detail": "sample",
      "watching": {
        "running": false,
        "reason": "sample"
      }
    }
  },
  "email.inbound.status": {
    "input": {},
    "output": {
      "enabled": false,
      "running": false,
      "mode": "sample",
      "reason": "sample",
      "account": "sample",
      "mailbox": "sample",
      "source": {
        "kind": "sample",
        "basis": "sample",
        "detail": "sample",
        "latency": "sample"
      },
      "capability": {
        "state": "sample",
        "reason": "sample",
        "detail": "sample",
        "fix": "sample"
      },
      "cursors": [
        {
          "account": "sample",
          "mailbox": "sample",
          "source": "sample",
          "position": "sample",
          "updatedAt": "sample",
          "ageMs": 0
        }
      ],
      "expectations": [
        {
          "id": "sample",
          "serviceDomain": "sample",
          "recipientAddress": "sample",
          "purpose": "sample",
          "openedAt": "sample",
          "expiresAt": "sample",
          "remainingMs": 0
        }
      ],
      "retention": {
        "cursors": {
          "kept": 0,
          "maxCursors": 0
        },
        "records": {
          "kept": 0,
          "stored": 0,
          "retentionDays": 0,
          "maxRecords": 0,
          "maxBodyExcerptChars": 0,
          "reapedOnWrite": 0
        },
        "expectations": {
          "open": 0,
          "maxOpen": 0
        },
        "lastSweep": {
          "sweptAt": 0,
          "trigger": "sample",
          "summary": "sample",
          "failures": [
            "sample"
          ]
        }
      },
      "stores": [
        {
          "store": "sample",
          "state": "sample",
          "detail": "sample"
        }
      ],
      "noticeDelivery": {
        "state": "sample",
        "reason": "sample",
        "detail": "sample",
        "fix": "sample",
        "since": "sample",
        "unannounced": 0
      },
      "health": {
        "kind": "sample",
        "id": "sample",
        "label": "sample",
        "state": "sample",
        "enabled": false,
        "account": "sample",
        "mailbox": "sample",
        "mode": "sample",
        "reason": "sample"
      }
    }
  },
  "email.inbox.list": {
    "input": {
      "limit": 0,
      "since": "sample",
      "unreadOnly": false,
      "before": 0
    },
    "output": {
      "messages": [
        {
          "uid": 0,
          "from": "sample",
          "subject": "sample",
          "date": "sample",
          "unread": false,
          "bodyPreview": "sample",
          "messageId": "sample",
          "triageLabel": "spam",
          "screening": "screened",
          "screeningReason": "sample"
        }
      ],
      "total": 0,
      "unreadable": [
        {
          "uid": 0,
          "detail": "sample"
        }
      ],
      "uidValidity": 0
    }
  },
  "email.inbox.read": {
    "input": {
      "uid": 0
    },
    "output": {
      "uid": 0,
      "from": "sample",
      "subject": "sample",
      "date": "sample",
      "messageId": "sample",
      "bodyText": "sample",
      "bodyHtml": "sample",
      "attachments": [
        {
          "filename": "sample",
          "contentType": "sample",
          "sizeBytes": 0
        }
      ],
      "uidValidity": 0,
      "bodyUnavailable": [
        {
          "section": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "email.inbox.update": {
    "input": {
      "uid": 0,
      "action": "seen",
      "uidValidity": 0
    },
    "output": {
      "uid": 0,
      "action": "sample",
      "movedTo": "sample"
    }
  },
  "email.send": {
    "input": {
      "to": "sample",
      "subject": "sample",
      "body": "sample",
      "inReplyTo": "sample",
      "confirm": false,
      "clientSendId": "sample"
    },
    "output": {
      "messageId": "sample",
      "sentAt": "sample",
      "repeated": false
    }
  },
  "flags.graduation.report": {
    "input": {},
    "output": {
      "generatedAt": 0,
      "entries": [
        {
          "flagId": "sample",
          "name": "sample",
          "tier": 0,
          "currentDefault": "enabled",
          "runtimeToggleable": false,
          "state": "dark",
          "evidence": {
            "instrumentation": "divergence-simulation",
            "divergence": {
              "divergenceRate": 0,
              "totalEvaluations": 0,
              "gateStatus": "allowed"
            },
            "note": "sample"
          },
          "blocker": {
            "reason": "sample",
            "date": "sample"
          },
          "note": "sample"
        }
      ],
      "summary": {
        "total": 0,
        "dark": 0,
        "soaking": 0,
        "graduateCandidate": 0,
        "graduated": 0,
        "blocked": 0
      },
      "releaseBlockers": [
        "sample"
      ]
    }
  },
  "flags.status": {
    "input": {},
    "output": {
      "pendingRestart": [
        {
          "featureId": "sample",
          "running": "enabled",
          "saved": "enabled"
        }
      ]
    }
  },
  "fleet.archive": {
    "input": {
      "id": "sample"
    },
    "output": {
      "archived": false,
      "count": 0,
      "reason": "sample"
    }
  },
  "fleet.archived.list": {
    "input": {},
    "output": {
      "capturedAt": 0,
      "nodes": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ]
    }
  },
  "fleet.archiveFinished": {
    "input": {},
    "output": {
      "archivedCount": 0
    }
  },
  "fleet.attempts.judge": {
    "input": {
      "groupId": "sample"
    },
    "output": {
      "proposedWinnerItemId": "sample",
      "reasons": [
        "sample"
      ],
      "model": "sample",
      "scoredBy": "model"
    }
  },
  "fleet.attempts.list": {
    "input": {
      "workstreamId": "sample"
    },
    "output": {
      "groups": [
        {
          "groupId": "sample",
          "workstreamId": "sample",
          "sourceTitle": "sample",
          "ready": false,
          "candidates": [
            {
              "itemId": "sample",
              "attemptIndex": 0,
              "state": "held-merge",
              "title": "sample",
              "worktreePath": "sample",
              "branch": "sample",
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0,
                "llmCallCount": 0,
                "turnCount": 0,
                "toolCallCount": 0,
                "costUsd": 0,
                "costState": "priced",
                "costSource": "user",
                "pricingAsOf": "sample"
              },
              "failureReason": "sample",
              "diff": {
                "files": [
                  "sample"
                ],
                "unifiedDiff": "sample",
                "stat": "sample"
              }
            }
          ],
          "attemptCount": 0,
          "selectableCandidateCount": 0,
          "unresolved": [
            {
              "itemId": "sample",
              "attemptIndex": 0,
              "title": "sample",
              "state": "sample",
              "reason": "sample"
            }
          ],
          "autoAccept": false,
          "judgment": {
            "proposedWinnerItemId": "sample",
            "reasons": [
              "sample"
            ],
            "model": "sample",
            "scoredBy": "model"
          }
        }
      ]
    }
  },
  "fleet.attempts.pick": {
    "input": {
      "groupId": "sample",
      "winnerItemId": "sample",
      "confirm": false
    },
    "output": {
      "applied": false,
      "groupId": "sample",
      "winnerItemId": "sample",
      "loserItemIds": [
        "sample"
      ],
      "losers": [
        {
          "id": "sample",
          "outcome": {
            "state": "done",
            "observed": {
              "how": "sample",
              "at": 0
            },
            "check": "sample",
            "since": 0,
            "refusal": {
              "code": "sample",
              "state": "sample",
              "reason": "sample",
              "next": [
                "sample"
              ],
              "retryable": false
            }
          }
        }
      ],
      "auto": false,
      "requiresConfirm": false,
      "group": {
        "groupId": "sample",
        "workstreamId": "sample",
        "sourceTitle": "sample",
        "ready": false,
        "candidates": [
          {
            "itemId": "sample",
            "attemptIndex": 0,
            "state": "held-merge",
            "title": "sample",
            "worktreePath": "sample",
            "branch": "sample",
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "llmCallCount": 0,
              "turnCount": 0,
              "toolCallCount": 0,
              "costUsd": 0,
              "costState": "priced",
              "costSource": "user",
              "pricingAsOf": "sample"
            },
            "failureReason": "sample",
            "diff": {
              "files": [
                "sample"
              ],
              "unifiedDiff": "sample",
              "stat": "sample"
            }
          }
        ],
        "attemptCount": 0,
        "selectableCandidateCount": 0,
        "unresolved": [
          {
            "itemId": "sample",
            "attemptIndex": 0,
            "title": "sample",
            "state": "sample",
            "reason": "sample"
          }
        ],
        "autoAccept": false,
        "judgment": {
          "proposedWinnerItemId": "sample",
          "reasons": [
            "sample"
          ],
          "model": "sample",
          "scoredBy": "model"
        }
      }
    }
  },
  "fleet.clean": {
    "input": {
      "dryRun": false,
      "orphaned": false,
      "hung": false,
      "stalledForMs": 0,
      "projectRoot": "sample",
      "includeDetached": false,
      "kinds": [
        "agent"
      ]
    },
    "output": {
      "dryRun": false,
      "daemonHost": "sample",
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      },
      "inspected": 0,
      "matched": [
        {
          "id": "sample",
          "kind": "agent",
          "label": "sample",
          "state": "thinking",
          "reason": "orphaned",
          "detail": "sample",
          "projectRoot": "sample",
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "stopped": false
        }
      ],
      "stopped": 0,
      "affected": [
        "sample"
      ],
      "skipped": 0
    }
  },
  "fleet.conflicts.list": {
    "input": {
      "workstreamId": "sample"
    },
    "output": {
      "conflicts": [
        {
          "workstreamId": "sample",
          "itemId": "sample",
          "title": "sample",
          "worktreePath": "sample",
          "branch": "sample",
          "files": [
            "sample"
          ],
          "resolutionSessionId": "sample"
        }
      ]
    }
  },
  "fleet.conflicts.resolve": {
    "input": {
      "itemId": "sample"
    },
    "output": {
      "itemId": "sample",
      "sessionId": "sample",
      "worktreePath": "sample",
      "files": [
        "sample"
      ]
    }
  },
  "fleet.conflicts.retry": {
    "input": {
      "itemId": "sample"
    },
    "output": {
      "itemId": "sample",
      "outcome": "merged"
    }
  },
  "fleet.graph.get": {
    "input": {
      "workstreamId": "sample"
    },
    "output": {
      "workstreamId": "sample",
      "title": "sample",
      "nodes": [
        {
          "id": "sample",
          "title": "sample",
          "state": "sample",
          "cluster": "sample",
          "files": [
            "sample"
          ],
          "mergeState": "sample",
          "blockedReason": "sample",
          "orphaned": false,
          "remainingDepth": 0,
          "stalled": false,
          "agentId": "sample"
        }
      ],
      "edges": [
        {
          "from": "sample",
          "to": "sample"
        }
      ],
      "pool": {
        "ready": 0,
        "running": 0,
        "atCap": false,
        "capKey": "sample",
        "maxSize": 0,
        "refusal": "sample"
      }
    }
  },
  "fleet.interrupt": {
    "input": {
      "id": "sample",
      "cascade": false
    },
    "output": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.list": {
    "input": {
      "kinds": [
        "sample"
      ],
      "states": [
        "sample"
      ],
      "limit": 0,
      "cursor": "sample"
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ],
      "nextCursor": "sample",
      "hasMore": false,
      "capturedAt": 0,
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      }
    }
  },
  "fleet.observed.steer": {
    "input": {
      "id": "sample",
      "text": "sample",
      "submit": false
    },
    "output": {
      "queued": false,
      "submitted": false,
      "declined": false,
      "messageId": "sample",
      "reason": "sample",
      "sent": [
        "text"
      ],
      "failed": "text"
    }
  },
  "fleet.resume": {
    "input": {
      "id": "sample",
      "cascade": false
    },
    "output": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.snapshot": {
    "input": {},
    "output": {
      "capturedAt": 0,
      "nodes": [
        {
          "id": "sample",
          "kind": "agent",
          "serves": "you",
          "progress": {
            "filesRead": 0,
            "filesChanged": 0
          },
          "schedule": {
            "cadence": {
              "kind": "every",
              "intervalMs": 0
            },
            "lastRunAt": 0,
            "lastOutcome": "delivered",
            "firedCount": 0,
            "lastFiredAt": 0,
            "since": 0
          },
          "parentId": "sample",
          "label": "sample",
          "task": "sample",
          "state": "thinking",
          "startedAt": 0,
          "completedAt": 0,
          "elapsedMs": 0,
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0,
            "llmCallCount": 0,
            "turnCount": 0,
            "toolCallCount": 0
          },
          "model": "sample",
          "provider": "sample",
          "costUsd": 0,
          "costState": "priced",
          "costSource": "user",
          "pricingAsOf": "sample",
          "currentActivity": {
            "kind": "tool",
            "text": "sample",
            "toolName": "sample",
            "at": 0
          },
          "capabilities": {
            "interruptible": false,
            "killable": false,
            "pausable": false,
            "resumable": false,
            "steerable": false
          },
          "needsAttention": {
            "reason": "approval",
            "detail": "sample"
          },
          "sessionRef": {
            "sessionId": "sample",
            "agentId": "sample"
          },
          "check": {
            "criteria": [
              {
                "id": "sample",
                "text": "sample",
                "verdict": "unread",
                "outcome": "act",
                "severity": "critical"
              }
            ],
            "met": 0,
            "judged": 0,
            "nudges": 0,
            "lastCheckAt": 0
          },
          "observed": {
            "externalKind": "claude-code",
            "pid": 0,
            "cwd": "sample",
            "liveness": {
              "state": "active",
              "cpuSeconds": 0,
              "detail": "sample"
            },
            "steer": {
              "kind": "tmux",
              "paneId": "sample",
              "tty": "sample",
              "reason": "sample"
            },
            "steerDrillInOnly": false
          },
          "origin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "projectRoot": "sample"
        }
      ],
      "truncated": false,
      "totalCount": 0,
      "daemon": {
        "host": "sample",
        "pid": 0,
        "version": "sample",
        "startedAt": 0
      }
    }
  },
  "fleet.steer": {
    "input": {
      "id": "sample",
      "text": "sample"
    },
    "output": {
      "queued": false,
      "messageId": "sample",
      "woke": false,
      "reason": "sample"
    }
  },
  "fleet.stop": {
    "input": {
      "id": "sample",
      "cascade": false
    },
    "output": {
      "id": "sample",
      "action": "sample",
      "affected": [
        "sample"
      ]
    }
  },
  "fleet.unarchive": {
    "input": {
      "id": "sample"
    },
    "output": {
      "restored": 0
    }
  },
  "health.snapshot": {
    "input": {},
    "output": {
      "overall": "healthy",
      "degradedDomains": [
        "sample"
      ],
      "providerProblems": [
        "sample"
      ],
      "mcpProblems": {
        "degraded": [
          "sample"
        ],
        "quarantined": [
          "sample"
        ]
      },
      "integrationProblems": [
        "sample"
      ],
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "ops.doctor": {
    "input": {
      "symptom": "sample"
    },
    "output": {
      "symptom": "sample",
      "playbooks": [
        {
          "id": "sample",
          "name": "sample",
          "checks": [
            {
              "id": "sample",
              "label": "sample",
              "outcome": "pass",
              "severity": "info",
              "summary": "sample"
            }
          ],
          "steps": [
            {
              "step": 0,
              "title": "sample",
              "action": "sample",
              "kind": "command",
              "command": "sample",
              "expectedOutcome": "sample",
              "automatable": false
            }
          ]
        }
      ],
      "available": [
        {
          "id": "sample",
          "name": "sample"
        }
      ]
    }
  },
  "ops.memory.get": {
    "input": {},
    "output": {
      "tier": "normal",
      "budgetMb": 0,
      "rssMb": 0,
      "heapUsedMb": 0,
      "heapTotalMb": 0,
      "usedPct": 0,
      "refusingExpensiveWork": false,
      "caches": [
        {
          "id": "sample",
          "name": "sample",
          "entries": 0,
          "estimatedBytes": 0
        }
      ],
      "pausedJobs": [
        "sample"
      ],
      "tripwire": {
        "armed": false,
        "sustainedSec": 0,
        "rateMbPerSec": 0,
        "thresholdMbPerSec": 0
      },
      "thresholds": {
        "elevatedPct": 0,
        "highPct": 0,
        "criticalPct": 0
      },
      "hardLimit": {
        "pct": 0,
        "mb": 0,
        "ceilingMb": 0
      },
      "configFallback": {
        "settings": [
          "sample"
        ],
        "reason": "sample"
      }
    }
  },
  "power.keepAwake.set": {
    "input": {
      "enabled": false
    },
    "output": {
      "platform": "sample",
      "work": {
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "reasons": [
          "sample"
        ],
        "heldSince": 0,
        "capMinutes": 0,
        "capExpiresAt": 0,
        "capExpired": false
      },
      "keepAwake": {
        "enabled": false,
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "note": "sample",
        "state": "off"
      },
      "sleepEdge": {
        "watching": false,
        "note": "sample"
      }
    }
  },
  "power.status.get": {
    "input": {},
    "output": {
      "platform": "sample",
      "work": {
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "reasons": [
          "sample"
        ],
        "heldSince": 0,
        "capMinutes": 0,
        "capExpiresAt": 0,
        "capExpired": false
      },
      "keepAwake": {
        "enabled": false,
        "held": false,
        "grantedClasses": [
          "handle-lid-switch"
        ],
        "deniedClasses": [
          "handle-lid-switch"
        ],
        "note": "sample",
        "state": "off"
      },
      "sleepEdge": {
        "watching": false,
        "note": "sample"
      }
    }
  },
  "runtime.state.get": {
    "input": {
      "domains": "sample"
    },
    "output": {
      "capturedAt": 0,
      "domains": {},
      "available": [
        "sample"
      ],
      "unknown": [
        "sample"
      ],
      "truncated": false
    }
  },
  "voice.local.install": {
    "input": {},
    "output": {
      "state": "running",
      "startedAt": 0,
      "joined": false
    }
  },
  "voice.local.status": {
    "input": {},
    "output": {
      "platform": "sample",
      "state": "not-provisioned",
      "tts": {
        "engine": "sample",
        "binaryPresent": false,
        "voicePresent": false,
        "binaryPath": "sample",
        "modelPath": "sample"
      },
      "stt": {
        "engine": "sample",
        "supported": false,
        "state": "not-provisioned",
        "binaryPresent": false,
        "modelPresent": false,
        "binaryPath": "sample",
        "modelPath": "sample",
        "reason": "sample"
      },
      "offerBytes": 0,
      "installInProgress": {
        "startedAt": 0,
        "components": [
          {
            "component": "sample",
            "phase": "skip",
            "message": "sample",
            "bytesTotal": 0,
            "bytesDone": 0
          }
        ]
      },
      "lastInstall": {
        "startedAt": 0,
        "finishedAt": 0,
        "receipt": {
          "proof": {
            "proved": false,
            "stage": "synthesize",
            "phrase": "sample",
            "transcript": "sample",
            "wordOverlap": 0,
            "comparison": "yes",
            "proofBasis": "native-word-sequence",
            "error": "sample",
            "summary": "sample"
          },
          "notes": [
            "sample"
          ],
          "provisioned": false,
          "platform": "sample",
          "tts": {
            "engine": "sample",
            "state": "provisioned",
            "binaryPath": "sample",
            "modelPath": "sample",
            "reason": "sample"
          },
          "stt": {
            "engine": "sample",
            "state": "provisioned",
            "binaryPath": "sample",
            "modelPath": "sample",
            "reason": "sample"
          },
          "components": [
            {
              "id": "sample",
              "state": "installed",
              "bytes": 0,
              "error": "sample"
            }
          ],
          "configured": {
            "set": [
              {
                "key": "sample",
                "value": "sample"
              }
            ],
            "skipped": [
              {
                "key": "sample",
                "reason": "sample"
              }
            ],
            "superseded": [
              {
                "key": "sample",
                "previousValue": "sample",
                "value": "sample"
              }
            ]
          }
        },
        "error": "sample"
      }
    }
  },
  "voice.setup": {
    "input": {
      "intent": "wake",
      "surface": "tui",
      "acceptProposals": false,
      "ttsChoice": "sample"
    },
    "output": {
      "plan": {
        "intent": "sample",
        "shapes": [
          "guided-walkthrough"
        ],
        "steps": [
          {
            "kind": "do",
            "subject": "sample",
            "message": "sample",
            "options": [
              {
                "id": "sample",
                "label": "sample",
                "trade": "sample"
              }
            ]
          }
        ]
      },
      "rendered": "sample",
      "complete": false,
      "installStarted": {
        "state": "running",
        "startedAt": 0,
        "joined": false
      }
    }
  },
  "voice.wake.model.get": {
    "input": {
      "component": "classifier",
      "offset": 0,
      "maxBytes": 0
    },
    "output": {
      "component": "classifier",
      "offset": 0,
      "bytes": 0,
      "totalBytes": 0,
      "sha256": "sample",
      "dataBase64": "sample",
      "complete": false
    }
  },
  "voice.wake.provision": {
    "input": {},
    "output": {
      "ready": false,
      "mobileFormatReady": false,
      "vadReady": false,
      "modelVersion": "sample",
      "noticePath": "sample",
      "embeddingNoticePath": "sample",
      "recallIsSyntheticOnly": false,
      "outcomes": [
        {
          "component": "classifier",
          "state": "installed",
          "path": "sample",
          "bytes": 0,
          "error": "sample"
        }
      ]
    }
  },
  "voice.wake.status": {
    "input": {},
    "output": {
      "ready": false,
      "reason": "sample",
      "classifier": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "mobileClassifier": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "notice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "embedding": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "embeddingNotice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vad": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vadNotice": {
        "path": "sample",
        "verified": false,
        "corrupt": false,
        "bytes": 0
      },
      "vadReady": false,
      "downloadBytes": 0,
      "modelVersion": "sample",
      "recallIsSyntheticOnly": false
    }
  },
  "hooks.trace.post": {
    "input": {
      "program": "tui",
      "project": "sample",
      "runs": [
        {
          "id": "sample",
          "at": 0,
          "point": "sample",
          "on": "sample",
          "hook": "sample",
          "type": "command",
          "pattern": "sample",
          "ok": false,
          "decision": "allow",
          "reason": "sample",
          "changedInput": false,
          "addedContext": false,
          "error": "sample",
          "durationMs": 0,
          "background": false,
          "sessionId": "sample"
        }
      ]
    },
    "output": {
      "recorded": 0,
      "refused": 0,
      "detail": {}
    }
  },
  "inbound.telegram.cancel": {
    "input": {
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      }
    },
    "output": {
      "outcome": "cancelled",
      "execution": "not-started"
    }
  },
  "inbound.telegram.configure": {
    "input": {
      "chatId": "sample",
      "threadId": "sample",
      "accountId": "sample",
      "pendingRetention": "memory-only-until-deadline",
      "pendingRetentionMs": 0,
      "configurationLifetimeMs": 0,
      "onExpiry": "release-original-and-hold"
    },
    "output": {
      "outcome": "configured",
      "configurationId": "sample",
      "accountIdentity": {
        "id": "sample",
        "username": "sample",
        "revision": "sample"
      },
      "expiresAt": 0,
      "pendingRetentionMs": 0,
      "processing": "requires-per-message-approval",
      "restart": "selected-route-held-without-original-or-grant"
    }
  },
  "inbound.telegram.decide": {
    "input": {
      "approvalId": "sample",
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      },
      "approved": false,
      "choices": {
        "processingPurpose": "accept-external-message-for-owner-review",
        "sourceRetention": "memory-only-until-review-close-or-deadline",
        "sourceRetentionMs": 0,
        "derivedRecord": "external-source-reference-only-v1",
        "derivedRecordRetentionMs": 0,
        "execution": "none",
        "ownerMayReadOriginal": true
      }
    },
    "output": {
      "outcome": "transferred",
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      },
      "execution": "not-started"
    }
  },
  "inbound.telegram.list": {
    "input": {},
    "output": {
      "outcome": "listed",
      "records": [
        {
          "id": "sample",
          "ref": {
            "sessionId": "sample",
            "inputId": "sample",
            "sourceId": "sample",
            "sourceRevision": "sample",
            "requestId": "sample"
          },
          "origin": {
            "kind": "external-original",
            "accountId": "sample",
            "accountRevision": "sample",
            "routeId": "sample",
            "routeRevision": "sample"
          },
          "configurationId": "sample",
          "ownerRevision": "sample",
          "owner": {
            "kind": "pairing-token",
            "principalId": "sample",
            "tokenId": "sample",
            "authorityId": "sample",
            "authorityRevision": "sample",
            "scopes": [
              "sample"
            ]
          },
          "workspaceRevision": "sample",
          "approvalId": "sample",
          "choices": {
            "processingPurpose": "accept-external-message-for-owner-review",
            "sourceRetention": "memory-only-until-review-close-or-deadline",
            "sourceRetentionMs": 0,
            "derivedRecord": "external-source-reference-only-v1",
            "derivedRecordRetentionMs": 0,
            "execution": "none",
            "ownerMayReadOriginal": true
          },
          "acceptedAt": 0,
          "sourceExpiresAt": 0,
          "recordExpiresAt": 0,
          "state": "accepted-for-review",
          "execution": "not-started"
        }
      ],
      "pending": [
        {
          "ref": {
            "sessionId": "sample",
            "inputId": "sample",
            "sourceId": "sample",
            "sourceRevision": "sample",
            "requestId": "sample"
          },
          "approvalId": "sample",
          "sourceExpiresAt": 0,
          "outcome": "awaiting-owner"
        }
      ],
      "chats": [
        {
          "configurationId": "sample",
          "keepsNewMessages": false
        }
      ]
    }
  },
  "inbound.telegram.read": {
    "input": {
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      }
    },
    "output": {
      "outcome": "recorded",
      "record": {
        "id": "sample",
        "ref": {
          "sessionId": "sample",
          "inputId": "sample",
          "sourceId": "sample",
          "sourceRevision": "sample",
          "requestId": "sample"
        },
        "origin": {
          "kind": "external-original",
          "accountId": "sample",
          "accountRevision": "sample",
          "routeId": "sample",
          "routeRevision": "sample"
        },
        "configurationId": "sample",
        "ownerRevision": "sample",
        "owner": {
          "kind": "pairing-token",
          "principalId": "sample",
          "tokenId": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopes": [
            "sample"
          ]
        },
        "workspaceRevision": "sample",
        "approvalId": "sample",
        "choices": {
          "processingPurpose": "accept-external-message-for-owner-review",
          "sourceRetention": "memory-only-until-review-close-or-deadline",
          "sourceRetentionMs": 0,
          "derivedRecord": "external-source-reference-only-v1",
          "derivedRecordRetentionMs": 0,
          "execution": "none",
          "ownerMayReadOriginal": true
        },
        "acceptedAt": 0,
        "sourceExpiresAt": 0,
        "recordExpiresAt": 0,
        "state": "accepted-for-review",
        "execution": "not-started"
      },
      "source": "available-in-memory",
      "recovery": "owner-review-available",
      "original": {
        "text": "sample",
        "unsupportedSources": [
          {
            "kind": "sample",
            "label": "sample"
          }
        ]
      }
    }
  },
  "inbound.telegram.release": {
    "input": {
      "configurationId": "sample"
    },
    "output": {
      "outcome": "released",
      "route": "normal-handling-resumes"
    }
  },
  "inbound.telegram.revoke": {
    "input": {
      "configurationId": "sample"
    },
    "output": {
      "outcome": "revoked",
      "route": "remains-selected-and-held"
    }
  },
  "inbound.telegram.status": {
    "input": {
      "ref": {
        "sessionId": "sample",
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "requestId": "sample"
      }
    },
    "output": {
      "outcome": "recorded",
      "record": {
        "id": "sample",
        "ref": {
          "sessionId": "sample",
          "inputId": "sample",
          "sourceId": "sample",
          "sourceRevision": "sample",
          "requestId": "sample"
        },
        "origin": {
          "kind": "external-original",
          "accountId": "sample",
          "accountRevision": "sample",
          "routeId": "sample",
          "routeRevision": "sample"
        },
        "configurationId": "sample",
        "ownerRevision": "sample",
        "owner": {
          "kind": "pairing-token",
          "principalId": "sample",
          "tokenId": "sample",
          "authorityId": "sample",
          "authorityRevision": "sample",
          "scopes": [
            "sample"
          ]
        },
        "workspaceRevision": "sample",
        "approvalId": "sample",
        "choices": {
          "processingPurpose": "accept-external-message-for-owner-review",
          "sourceRetention": "memory-only-until-review-close-or-deadline",
          "sourceRetentionMs": 0,
          "derivedRecord": "external-source-reference-only-v1",
          "derivedRecordRetentionMs": 0,
          "execution": "none",
          "ownerMayReadOriginal": true
        },
        "acceptedAt": 0,
        "sourceExpiresAt": 0,
        "recordExpiresAt": 0,
        "state": "accepted-for-review",
        "execution": "not-started"
      },
      "source": "available-in-memory",
      "recovery": "owner-review-available",
      "original": {
        "text": "sample",
        "unsupportedSources": [
          {
            "kind": "sample",
            "label": "sample"
          }
        ]
      }
    }
  },
  "intelligence.snapshot": {
    "input": {},
    "output": {
      "diagnosticsStatus": "sample",
      "symbolSearchStatus": "sample",
      "hoverStatus": "sample",
      "languageServers": [
        {
          "language": "sample",
          "state": "sample"
        }
      ],
      "errorCount": 0,
      "warningCount": 0
    }
  },
  "judgment.battery.run": {
    "input": {
      "protocolVersion": 1,
      "requestId": "sample",
      "battery": "webui.models.catalog-provider-match",
      "batteryVersion": 1,
      "input": {
        "providerId": "sample",
        "keys": [
          "sample"
        ]
      }
    },
    "output": {
      "protocolVersion": 1,
      "requestId": "sample",
      "battery": "webui.models.catalog-provider-match",
      "batteryVersion": 1,
      "status": "settled",
      "value": {
        "matches": [
          false
        ]
      },
      "readings": {},
      "outcome": "act",
      "evidence": [
        {
          "decisionId": "sample",
          "model": "sample",
          "requestedModel": "sample",
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0
          },
          "latencyMs": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.askHomeGraph": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "query": "sample",
      "limit": 0,
      "mode": "sample",
      "includeSources": false,
      "includeConfidence": false,
      "includeLinkedObjects": false,
      "timeoutMs": 0
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "query": "sample",
      "answer": {},
      "results": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.browse": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.export": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample"
    },
    "output": {
      "version": 0,
      "exportedAt": 0,
      "spaceId": "sample",
      "installationId": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "extractions": [
        {
          "id": "sample",
          "sourceId": "sample",
          "artifactId": "sample",
          "extractorId": "sample",
          "format": "sample",
          "title": "sample",
          "summary": "sample",
          "excerpt": "sample",
          "sections": [
            "sample"
          ],
          "links": [
            "sample"
          ],
          "estimatedTokens": 0,
          "structure": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.generateHomeGraphPacket": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "packetKind": "sample",
      "title": "sample",
      "sharingProfile": "sample",
      "includeFields": [
        "sample"
      ],
      "excludeFields": [
        "sample"
      ],
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.generateRoomPage": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "areaId": "sample",
      "roomId": "sample",
      "title": "sample",
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.import": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "data": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "imported": {}
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphArtifact": {
    "input": {
      "artifactId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphNote": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "title": "sample",
      "body": "sample",
      "category": "sample",
      "tags": [
        "sample"
      ],
      "target": {},
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.ingestHomeGraphUrl": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "url": "sample",
      "title": "sample",
      "tags": [
        "sample"
      ],
      "target": {},
      "allowPrivateHosts": false,
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.linkHomeGraphKnowledge": {
    "input": {
      "sourceId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "edge": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "target": {}
    }
  },
  "homeassistant.homeGraph.listHomeGraphIssues": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "status": "sample",
      "severity": "sample",
      "code": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.map": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "cursor": "sample",
      "includeSources": false,
      "includeIssues": false,
      "includeGenerated": false,
      "query": "sample",
      "recordKinds": [
        "sample"
      ],
      "ids": [
        "sample"
      ],
      "linkedToIds": [
        "sample"
      ],
      "nodeKinds": [
        "sample"
      ],
      "sourceTypes": [
        "sample"
      ],
      "sourceStatuses": [
        "sample"
      ],
      "nodeStatuses": [
        "sample"
      ],
      "issueCodes": [
        "sample"
      ],
      "issueStatuses": [
        "sample"
      ],
      "issueSeverities": [
        "sample"
      ],
      "edgeRelations": [
        "sample"
      ],
      "tags": [
        "sample"
      ],
      "minConfidence": 0,
      "objectKinds": [
        "sample"
      ],
      "entityIds": [
        "sample"
      ],
      "deviceIds": [
        "sample"
      ],
      "areaIds": [
        "sample"
      ],
      "integrationIds": [
        "sample"
      ],
      "integrationDomains": [
        "sample"
      ],
      "domains": [
        "sample"
      ],
      "deviceClasses": [
        "sample"
      ],
      "labels": [
        "sample"
      ],
      "ha": {
        "objectKinds": [
          "sample"
        ],
        "entityIds": [
          "sample"
        ],
        "deviceIds": [
          "sample"
        ],
        "areaIds": [
          "sample"
        ],
        "integrationIds": [
          "sample"
        ],
        "integrationDomains": [
          "sample"
        ],
        "domains": [
          "sample"
        ],
        "deviceClasses": [
          "sample"
        ],
        "labels": [
          "sample"
        ]
      }
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "generatedAt": 0,
      "width": 0,
      "height": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "totalNodeCount": 0,
      "totalEdgeCount": 0,
      "nextCursor": "sample",
      "facets": {
        "recordKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceTypes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueCodes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueSeverities": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "edgeRelations": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "tags": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "homeAssistant": {}
      },
      "nodes": [
        {
          "id": "sample",
          "recordKind": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "x": 0,
          "y": 0,
          "radius": 0,
          "metadata": {}
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromId": "sample",
          "toId": "sample",
          "source": "sample",
          "target": "sample",
          "fromTitle": "sample",
          "toTitle": "sample",
          "sourceTitle": "sample",
          "targetTitle": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {}
        }
      ],
      "svg": "sample"
    }
  },
  "homeassistant.homeGraph.pages.list": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "includeMarkdown": false
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "pages": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.refinement.run": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "gapIds": [
        "sample"
      ],
      "sourceIds": [
        "sample"
      ],
      "limit": 0,
      "maxRunMs": 0,
      "force": false
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "result": {
        "scannedGaps": 0,
        "candidateGaps": 0,
        "processedGaps": 0,
        "createdGaps": 0,
        "repairableGaps": 0,
        "suppressedGaps": 0,
        "skippedGaps": 0,
        "searched": 0,
        "ingestedSources": 0,
        "linkedRepairs": 0,
        "blockedGaps": 0,
        "closedGaps": 0,
        "queuedTasks": 0,
        "requestedLimit": 0,
        "effectiveLimit": 0,
        "coalesced": false,
        "truncated": false,
        "budgetExhausted": false,
        "taskIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "errors": [
          "sample"
        ]
      }
    }
  },
  "homeassistant.homeGraph.refinement.task.cancel": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "id": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.refinement.task.get": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "id": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.refinement.tasks.list": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "state": "sample",
      "subjectId": "sample",
      "gapId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "tasks": [
        {
          "id": "sample",
          "spaceId": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "subjectTitle": "sample",
          "subjectType": "sample",
          "gapId": "sample",
          "issueId": "sample",
          "state": "detected",
          "priority": "low",
          "trigger": "ingest",
          "budget": {},
          "attemptCount": 0,
          "blockedReason": "sample",
          "nextRepairAttemptAt": 0,
          "acceptedSourceIds": [
            "sample"
          ],
          "ingestedSourceIds": [
            "sample"
          ],
          "rejectedSourceUrls": [
            "sample"
          ],
          "promotedFactCount": 0,
          "sourceAssessments": [
            "sample"
          ],
          "trace": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.refreshDevicePassport": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "deviceId": "sample",
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "markdown": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifact": {}
    }
  },
  "homeassistant.homeGraph.reindex": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "maxRunMs": 0,
      "semanticLimit": 0,
      "semanticMaxRunMs": 0,
      "generatedPageLimit": 0,
      "force": false,
      "refreshPages": false
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "scanned": 0,
      "reparsed": 0,
      "skipped": 0,
      "failed": 0,
      "notExtractable": 0,
      "changedSourceCount": 0,
      "forcedSourceCount": 0,
      "skippedGeneratedPageArtifactCount": 0,
      "refreshedGeneratedPageCount": 0,
      "generatedPagePolicyVersion": "sample",
      "coalesced": false,
      "truncated": false,
      "budgetExhausted": false,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "failures": [
        "sample"
      ],
      "linked": [
        "sample"
      ],
      "semantic": {},
      "generated": {}
    }
  },
  "homeassistant.homeGraph.reset": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "dryRun": false,
      "preserveArtifacts": false
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "dryRun": false,
      "deleted": {},
      "artifactDeleteCandidates": 0,
      "artifactCleanup": {
        "referenced": 0,
        "held": 0,
        "unavailable": 0,
        "skipped": 0
      },
      "deletedArtifacts": 0,
      "preservedArtifacts": 0,
      "artifactsDeleted": false
    }
  },
  "homeassistant.homeGraph.reviewHomeGraphFact": {
    "input": {
      "issueId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "homeassistant.homeGraph.sources.list": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "homeassistant.homeGraph.status": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "sourceCount": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "issueCount": 0,
      "extractionCount": 0,
      "lastSnapshotAt": 0,
      "readiness": {},
      "capabilities": [
        "sample"
      ]
    }
  },
  "homeassistant.homeGraph.syncHomeGraph": {
    "input": {
      "installationId": "sample",
      "knowledgeSpaceId": "sample",
      "homeId": "sample",
      "title": "sample",
      "capturedAt": 0,
      "entities": [
        "sample"
      ],
      "devices": [
        "sample"
      ],
      "areas": [
        "sample"
      ],
      "automations": [
        "sample"
      ],
      "scripts": [
        "sample"
      ],
      "scenes": [
        "sample"
      ],
      "labels": [
        "sample"
      ],
      "integrations": [
        "sample"
      ],
      "helpers": [
        "sample"
      ],
      "pageAutomation": {},
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "installationId": "sample",
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "home": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "created": {},
      "generated": {
        "devicePassports": 0,
        "roomPages": 0,
        "artifacts": 0,
        "sources": 0,
        "deferredDevicePassports": 0,
        "deferredRoomPages": 0,
        "truncated": false,
        "errors": [
          "sample"
        ]
      },
      "counts": {}
    }
  },
  "homeassistant.homeGraph.unlinkHomeGraphKnowledge": {
    "input": {
      "sourceId": "sample"
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "edge": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "target": {}
    }
  },
  "knowledge.ask": {
    "input": {
      "query": "sample",
      "knowledgeSpaceId": "sample",
      "limit": 0,
      "mode": "sample",
      "includeSources": false,
      "includeConfidence": false,
      "includeLinkedObjects": false,
      "candidateSourceIds": [
        "sample"
      ],
      "candidateNodeIds": [
        "sample"
      ],
      "strictCandidates": false,
      "timeoutMs": 0,
      "metadata": {}
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "query": "sample",
      "answer": {
        "text": "sample",
        "mode": "sample",
        "confidence": 0,
        "sources": [
          {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "linkedObjects": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "facts": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "gaps": [
          {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "synthesized": false
      },
      "results": [
        {
          "kind": "sample",
          "id": "sample",
          "score": 0,
          "reason": "sample",
          "source": {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          },
          "node": {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        }
      ]
    }
  },
  "knowledge.candidate.decide": {
    "input": {
      "id": "sample",
      "decision": "accept",
      "decidedBy": "sample",
      "reason": "sample",
      "metadata": {}
    },
    "output": {
      "candidate": {
        "id": "sample",
        "candidateType": "sample",
        "status": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "title": "sample",
        "summary": "sample",
        "score": 0,
        "evidence": [
          "sample"
        ],
        "suggestedMemoryClass": "sample",
        "suggestedScope": "sample",
        "decidedAt": 0,
        "decidedBy": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.candidate.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "candidate": {
        "id": "sample",
        "candidateType": "sample",
        "status": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "title": "sample",
        "summary": "sample",
        "score": 0,
        "evidence": [
          "sample"
        ],
        "suggestedMemoryClass": "sample",
        "suggestedScope": "sample",
        "decidedAt": 0,
        "decidedBy": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.candidates.list": {
    "input": {
      "limit": 0,
      "offset": 0,
      "status": "sample",
      "subjectKind": "sample",
      "subjectId": "sample"
    },
    "output": {
      "candidates": [
        {
          "id": "sample",
          "candidateType": "sample",
          "status": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "title": "sample",
          "summary": "sample",
          "score": 0,
          "evidence": [
            "sample"
          ],
          "suggestedMemoryClass": "sample",
          "suggestedScope": "sample",
          "decidedAt": 0,
          "decidedBy": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "total": 0,
      "nextOffset": 0
    }
  },
  "knowledge.connector.doctor": {
    "input": {
      "id": "sample"
    },
    "output": {
      "report": {
        "connectorId": "sample",
        "ready": false,
        "summary": "sample",
        "checks": [
          {
            "id": "sample",
            "label": "sample",
            "status": "pass",
            "detail": "sample",
            "metadata": {}
          }
        ],
        "hints": [
          "sample"
        ],
        "metadata": {}
      }
    }
  },
  "knowledge.connector.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "connector": {
        "id": "sample",
        "displayName": "sample",
        "version": "sample",
        "description": "sample",
        "sourceType": "url",
        "inputSchema": {},
        "examples": [
          "sample"
        ],
        "capabilities": [
          "sample"
        ],
        "setup": {
          "version": "sample",
          "summary": "sample",
          "transportHints": [
            "sample"
          ],
          "steps": [
            "sample"
          ],
          "fields": [
            {
              "key": "sample",
              "label": "sample",
              "kind": "text",
              "optional": false,
              "source": "inline",
              "description": "sample"
            }
          ],
          "metadata": {}
        },
        "metadata": {}
      }
    }
  },
  "knowledge.connectors.list": {
    "input": {},
    "output": {
      "connectors": [
        {
          "id": "sample",
          "displayName": "sample",
          "version": "sample",
          "description": "sample",
          "sourceType": "url",
          "inputSchema": {},
          "examples": [
            "sample"
          ],
          "capabilities": [
            "sample"
          ],
          "setup": {
            "version": "sample",
            "summary": "sample",
            "transportHints": [
              "sample"
            ],
            "steps": [
              "sample"
            ],
            "fields": [
              {
                "key": "sample",
                "label": "sample",
                "kind": "text",
                "optional": false,
                "source": "inline",
                "description": "sample"
              }
            ],
            "metadata": {}
          },
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.extraction.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.extractions.list": {
    "input": {
      "limit": 0,
      "sourceId": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "extractions": [
        {
          "id": "sample",
          "sourceId": "sample",
          "artifactId": "sample",
          "extractorId": "sample",
          "format": "sample",
          "title": "sample",
          "summary": "sample",
          "excerpt": "sample",
          "sections": [
            "sample"
          ],
          "links": [
            "sample"
          ],
          "estimatedTokens": 0,
          "structure": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.graphql.mutate": {
    "input": {
      "query": "sample",
      "operationName": "sample",
      "variables": {}
    },
    "output": {
      "data": {},
      "errors": [
        "sample"
      ],
      "extensions": {}
    }
  },
  "knowledge.graphql.query": {
    "input": {
      "query": "sample",
      "operationName": "sample",
      "variables": {}
    },
    "output": {
      "data": {},
      "errors": [
        "sample"
      ],
      "extensions": {}
    }
  },
  "knowledge.graphql.schema": {
    "input": {},
    "output": {
      "language": "sample",
      "domain": "sample",
      "schema": "sample"
    }
  },
  "knowledge.ingest.artifact": {
    "input": {
      "artifactId": "sample",
      "path": "sample",
      "uri": "sample",
      "sourceType": "url",
      "title": "sample",
      "sessionId": "sample",
      "tags": [
        "sample"
      ],
      "folderPath": "sample",
      "allowPrivateHosts": false,
      "metadata": {}
    },
    "output": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.ingest.bookmarks": {
    "input": {
      "path": "sample",
      "sessionId": "sample",
      "allowPrivateHosts": false,
      "metadata": {}
    },
    "output": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.ingest.browserHistory": {
    "input": {
      "limit": 0,
      "sinceMs": 0,
      "browsers": [
        "sample"
      ],
      "sourceKinds": [
        "sample"
      ],
      "homeOverride": "sample",
      "sessionId": "sample",
      "connectorId": "sample",
      "metadata": {}
    },
    "output": {
      "imported": 0,
      "failed": 0,
      "captured": 0,
      "capturedSources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "outcomes": [
        {
          "canonicalUri": "sample",
          "sourceId": "sample",
          "capture": "completed",
          "compilation": "completed",
          "error": "sample"
        }
      ],
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ],
      "profiles": [
        {
          "family": "sample",
          "browser": "sample",
          "profileName": "sample",
          "profilePath": "sample",
          "historyPath": "sample",
          "bookmarksPath": "sample"
        }
      ]
    }
  },
  "knowledge.ingest.connector": {
    "input": {
      "input": "sample"
    },
    "output": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.ingest.url": {
    "input": {
      "url": "sample",
      "title": "sample",
      "sourceType": "url",
      "sessionId": "sample",
      "tags": [
        "sample"
      ],
      "folderPath": "sample",
      "allowPrivateHosts": false,
      "metadata": {}
    },
    "output": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactId": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.ingest.urls": {
    "input": {
      "path": "sample",
      "sessionId": "sample",
      "allowPrivateHosts": false,
      "metadata": {}
    },
    "output": {
      "imported": 0,
      "failed": 0,
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.issue.review": {
    "input": {
      "id": "sample",
      "action": "sample",
      "reviewer": "sample",
      "value": {}
    },
    "output": {
      "ok": false,
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "suppression": {},
      "appliedFacts": {}
    }
  },
  "knowledge.issues.list": {
    "input": {
      "limit": 0,
      "cursor": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.item.get": {
    "input": {
      "id": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "node": {
        "id": "sample",
        "kind": "sample",
        "slug": "sample",
        "title": "sample",
        "summary": "sample",
        "aliases": [
          "sample"
        ],
        "status": "sample",
        "confidence": 0,
        "sourceId": "sample",
        "subject": "sample",
        "subjectIds": [
          "sample"
        ],
        "targetHints": [
          {}
        ],
        "linkedObjectIds": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "issue": {
        "id": "sample",
        "severity": "sample",
        "code": "sample",
        "message": "sample",
        "status": "sample",
        "sourceId": "sample",
        "nodeId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "relatedEdges": [
        {
          "id": "sample",
          "fromKind": "sample",
          "fromId": "sample",
          "toKind": "sample",
          "toId": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "linkedSources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "linkedNodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.job-run.cancel": {
    "input": {
      "runId": "sample"
    },
    "output": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "status": "queued",
        "mode": "inline",
        "requestedAt": 0,
        "startedAt": 0,
        "completedAt": 0,
        "error": "sample",
        "result": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.job-runs.list": {
    "input": {
      "limit": 0,
      "jobId": "sample"
    },
    "output": {
      "runs": [
        {
          "id": "sample",
          "jobId": "sample",
          "status": "queued",
          "mode": "inline",
          "requestedAt": 0,
          "startedAt": 0,
          "completedAt": 0,
          "error": "sample",
          "result": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.job.get": {
    "input": {
      "jobId": "sample"
    },
    "output": {
      "job": {
        "id": "sample",
        "kind": "lint",
        "title": "sample",
        "description": "sample",
        "defaultMode": "inline",
        "metadata": {}
      }
    }
  },
  "knowledge.job.run": {
    "input": {
      "jobId": "sample",
      "mode": "inline",
      "sourceIds": [
        "sample"
      ],
      "limit": 0
    },
    "output": {
      "run": {
        "id": "sample",
        "jobId": "sample",
        "status": "queued",
        "mode": "inline",
        "requestedAt": 0,
        "startedAt": 0,
        "completedAt": 0,
        "error": "sample",
        "result": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.jobs.list": {
    "input": {},
    "output": {
      "jobs": [
        {
          "id": "sample",
          "kind": "lint",
          "title": "sample",
          "description": "sample",
          "defaultMode": "inline",
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.lint": {
    "input": {},
    "output": {
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.map": {
    "input": {
      "limit": 0,
      "cursor": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false,
      "includeSources": false,
      "includeIssues": false,
      "includeGenerated": false,
      "query": "sample",
      "recordKinds": [
        "sample"
      ],
      "ids": [
        "sample"
      ],
      "linkedToIds": [
        "sample"
      ],
      "nodeKinds": [
        "sample"
      ],
      "sourceTypes": [
        "sample"
      ],
      "sourceStatuses": [
        "sample"
      ],
      "nodeStatuses": [
        "sample"
      ],
      "issueCodes": [
        "sample"
      ],
      "issueStatuses": [
        "sample"
      ],
      "issueSeverities": [
        "sample"
      ],
      "edgeRelations": [
        "sample"
      ],
      "tags": [
        "sample"
      ],
      "minConfidence": 0
    },
    "output": {
      "ok": false,
      "spaceId": "sample",
      "title": "sample",
      "generatedAt": 0,
      "width": 0,
      "height": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "totalNodeCount": 0,
      "totalEdgeCount": 0,
      "nextCursor": "sample",
      "facets": {
        "recordKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeKinds": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceTypes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "sourceStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "nodeStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueCodes": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueStatuses": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "issueSeverities": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "edgeRelations": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "tags": [
          {
            "value": "sample",
            "count": 0,
            "label": "sample"
          }
        ],
        "homeAssistant": {}
      },
      "nodes": [
        {
          "id": "sample",
          "recordKind": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "x": 0,
          "y": 0,
          "radius": 0,
          "metadata": {}
        }
      ],
      "edges": [
        {
          "id": "sample",
          "fromId": "sample",
          "toId": "sample",
          "source": "sample",
          "target": "sample",
          "fromTitle": "sample",
          "toTitle": "sample",
          "sourceTitle": "sample",
          "targetTitle": "sample",
          "relation": "sample",
          "weight": 0,
          "metadata": {}
        }
      ],
      "svg": "sample"
    }
  },
  "knowledge.nodes.list": {
    "input": {
      "limit": 0,
      "cursor": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "nodes": [
        {
          "id": "sample",
          "kind": "sample",
          "slug": "sample",
          "title": "sample",
          "summary": "sample",
          "aliases": [
            "sample"
          ],
          "status": "sample",
          "confidence": 0,
          "sourceId": "sample",
          "subject": "sample",
          "subjectIds": [
            "sample"
          ],
          "targetHints": [
            {}
          ],
          "linkedObjectIds": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.packet": {
    "input": {
      "task": "sample",
      "writeScope": [
        "sample"
      ],
      "budgetLimit": 0,
      "detail": "compact",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "task": "sample",
      "writeScope": [
        "sample"
      ],
      "generatedAt": 0,
      "detail": "compact",
      "strategy": "sample",
      "budgetLimit": 0,
      "estimatedTokens": 0,
      "truncated": false,
      "totalCandidates": 0,
      "droppedCount": 0,
      "droppedForBudget": 0,
      "budgetExhausted": false,
      "items": [
        {
          "kind": "sample",
          "id": "sample",
          "title": "sample",
          "summary": "sample",
          "uri": "sample",
          "reason": "sample",
          "score": 0,
          "estimatedTokens": 0,
          "related": [
            "sample"
          ],
          "evidence": [
            "sample"
          ],
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.projection.materialize": {
    "input": {
      "kind": "overview"
    },
    "output": {
      "bundle": {
        "id": "sample",
        "target": {
          "targetId": "sample",
          "kind": "sample",
          "title": "sample",
          "description": "sample",
          "itemId": "sample",
          "defaultPath": "sample",
          "defaultFilename": "sample",
          "metadata": {}
        },
        "generatedAt": 0,
        "pageCount": 0,
        "pages": [
          {
            "path": "sample",
            "title": "sample",
            "format": "sample",
            "content": "sample",
            "itemIds": [
              "sample"
            ],
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "artifact": {
        "id": "sample",
        "kind": "sample",
        "mimeType": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "createdAt": 0,
        "expiresAt": 0,
        "sourceUri": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "linked": {
        "id": "sample",
        "fromKind": "sample",
        "fromId": "sample",
        "toKind": "sample",
        "toId": "sample",
        "relation": "sample",
        "weight": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      },
      "artifactCreated": false,
      "preservedUnscopedSourceIds": [
        "sample"
      ],
      "note": "sample"
    }
  },
  "knowledge.projection.render": {
    "input": {
      "kind": "overview"
    },
    "output": {
      "id": "sample",
      "target": {
        "targetId": "sample",
        "kind": "sample",
        "title": "sample",
        "description": "sample",
        "itemId": "sample",
        "defaultPath": "sample",
        "defaultFilename": "sample",
        "metadata": {}
      },
      "generatedAt": 0,
      "pageCount": 0,
      "pages": [
        {
          "path": "sample",
          "title": "sample",
          "format": "sample",
          "content": "sample",
          "itemIds": [
            "sample"
          ],
          "metadata": {}
        }
      ],
      "metadata": {}
    }
  },
  "knowledge.projections.list": {
    "input": {
      "limit": 0
    },
    "output": {
      "targets": [
        {
          "targetId": "sample",
          "kind": "sample",
          "title": "sample",
          "description": "sample",
          "itemId": "sample",
          "defaultPath": "sample",
          "defaultFilename": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "knowledge.refinement.run": {
    "input": {
      "knowledgeSpaceId": "sample",
      "spaceId": "sample",
      "gapIds": [
        "sample"
      ],
      "sourceIds": [
        "sample"
      ],
      "limit": 0,
      "maxRunMs": 0,
      "force": false
    },
    "output": {
      "scannedGaps": 0,
      "candidateGaps": 0,
      "processedGaps": 0,
      "createdGaps": 0,
      "repairableGaps": 0,
      "suppressedGaps": 0,
      "skippedGaps": 0,
      "searched": 0,
      "ingestedSources": 0,
      "linkedRepairs": 0,
      "blockedGaps": 0,
      "closedGaps": 0,
      "queuedTasks": 0,
      "requestedLimit": 0,
      "effectiveLimit": 0,
      "coalesced": false,
      "truncated": false,
      "budgetExhausted": false,
      "taskIds": [
        "sample"
      ],
      "ingestedSourceIds": [
        "sample"
      ],
      "errors": [
        "sample"
      ]
    }
  },
  "knowledge.refinement.task.cancel": {
    "input": {
      "id": "sample"
    },
    "output": {
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.refinement.task.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "task": {
        "id": "sample",
        "spaceId": "sample",
        "subjectKind": "sample",
        "subjectId": "sample",
        "subjectTitle": "sample",
        "subjectType": "sample",
        "gapId": "sample",
        "issueId": "sample",
        "state": "detected",
        "priority": "low",
        "trigger": "ingest",
        "budget": {},
        "attemptCount": 0,
        "blockedReason": "sample",
        "nextRepairAttemptAt": 0,
        "acceptedSourceIds": [
          "sample"
        ],
        "ingestedSourceIds": [
          "sample"
        ],
        "rejectedSourceUrls": [
          "sample"
        ],
        "promotedFactCount": 0,
        "sourceAssessments": [
          "sample"
        ],
        "trace": [
          "sample"
        ],
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.refinement.tasks.list": {
    "input": {
      "limit": 0,
      "spaceId": "sample",
      "knowledgeSpaceId": "sample",
      "state": "sample",
      "subjectKind": "sample",
      "subjectId": "sample",
      "gapId": "sample"
    },
    "output": {
      "tasks": [
        {
          "id": "sample",
          "spaceId": "sample",
          "subjectKind": "sample",
          "subjectId": "sample",
          "subjectTitle": "sample",
          "subjectType": "sample",
          "gapId": "sample",
          "issueId": "sample",
          "state": "detected",
          "priority": "low",
          "trigger": "ingest",
          "budget": {},
          "attemptCount": 0,
          "blockedReason": "sample",
          "nextRepairAttemptAt": 0,
          "acceptedSourceIds": [
            "sample"
          ],
          "ingestedSourceIds": [
            "sample"
          ],
          "rejectedSourceUrls": [
            "sample"
          ],
          "promotedFactCount": 0,
          "sourceAssessments": [
            "sample"
          ],
          "trace": [
            "sample"
          ],
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.reindex": {
    "input": {},
    "output": {
      "status": {
        "ready": false,
        "storagePath": "sample",
        "sourceCount": 0,
        "nodeCount": 0,
        "edgeCount": 0,
        "issueCount": 0,
        "extractionCount": 0,
        "jobRunCount": 0,
        "refinementTaskCount": 0,
        "usageCount": 0,
        "candidateCount": 0,
        "reportCount": 0,
        "scheduleCount": 0
      },
      "issues": [
        {
          "id": "sample",
          "severity": "sample",
          "code": "sample",
          "message": "sample",
          "status": "sample",
          "sourceId": "sample",
          "nodeId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.report.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "report": {
        "id": "sample",
        "kind": "sample",
        "title": "sample",
        "summary": "sample",
        "highlights": [
          "sample"
        ],
        "metrics": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.reports.list": {
    "input": {
      "limit": 0,
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "reports": [
        {
          "id": "sample",
          "kind": "sample",
          "title": "sample",
          "summary": "sample",
          "highlights": [
            "sample"
          ],
          "metrics": {},
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.schedule.delete": {
    "input": {
      "id": "sample"
    },
    "output": {
      "deleted": false
    }
  },
  "knowledge.schedule.enable": {
    "input": {
      "id": "sample",
      "enabled": false
    },
    "output": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedule.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedule.save": {
    "input": {
      "id": "sample",
      "jobId": "sample",
      "label": "sample",
      "enabled": false,
      "schedule": {
        "kind": "at",
        "at": 0
      },
      "metadata": {}
    },
    "output": {
      "schedule": {
        "id": "sample",
        "jobId": "sample",
        "label": "sample",
        "enabled": false,
        "schedule": {
          "kind": "at",
          "at": 0
        },
        "lastRunAt": 0,
        "nextRunAt": 0,
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.schedules.list": {
    "input": {
      "limit": 0
    },
    "output": {
      "schedules": [
        {
          "id": "sample",
          "jobId": "sample",
          "label": "sample",
          "enabled": false,
          "schedule": {
            "kind": "at",
            "at": 0
          },
          "lastRunAt": 0,
          "nextRunAt": 0,
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.search": {
    "input": {
      "query": "sample",
      "limit": 0,
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false,
      "includeSources": false,
      "includeNodes": false,
      "metadata": {}
    },
    "output": {
      "results": [
        {
          "kind": "sample",
          "id": "sample",
          "score": 0,
          "reason": "sample",
          "source": {
            "id": "sample",
            "connectorId": "sample",
            "sourceType": "url",
            "title": "sample",
            "sourceUri": "sample",
            "canonicalUri": "sample",
            "summary": "sample",
            "description": "sample",
            "tags": [
              "sample"
            ],
            "folderPath": "sample",
            "status": "sample",
            "artifactId": "sample",
            "contentHash": "sample",
            "lastCrawledAt": 0,
            "crawlError": "sample",
            "sessionId": "sample",
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          },
          "node": {
            "id": "sample",
            "kind": "sample",
            "slug": "sample",
            "title": "sample",
            "summary": "sample",
            "aliases": [
              "sample"
            ],
            "status": "sample",
            "confidence": 0,
            "sourceId": "sample",
            "subject": "sample",
            "subjectIds": [
              "sample"
            ],
            "targetHints": [
              {}
            ],
            "linkedObjectIds": [
              "sample"
            ],
            "metadata": {},
            "createdAt": 0,
            "updatedAt": 0
          }
        }
      ]
    }
  },
  "knowledge.source.extraction.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "extraction": {
        "id": "sample",
        "sourceId": "sample",
        "artifactId": "sample",
        "extractorId": "sample",
        "format": "sample",
        "title": "sample",
        "summary": "sample",
        "excerpt": "sample",
        "sections": [
          "sample"
        ],
        "links": [
          "sample"
        ],
        "estimatedTokens": 0,
        "structure": {},
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "knowledge.sources.list": {
    "input": {
      "limit": 0,
      "cursor": "sample",
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "items": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "hasMore": false,
      "nextCursor": "sample",
      "sources": [
        {
          "id": "sample",
          "connectorId": "sample",
          "sourceType": "url",
          "title": "sample",
          "sourceUri": "sample",
          "canonicalUri": "sample",
          "summary": "sample",
          "description": "sample",
          "tags": [
            "sample"
          ],
          "folderPath": "sample",
          "status": "sample",
          "artifactId": "sample",
          "contentHash": "sample",
          "lastCrawledAt": 0,
          "crawlError": "sample",
          "sessionId": "sample",
          "metadata": {},
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "knowledge.status": {
    "input": {
      "knowledgeSpaceId": "sample",
      "includeAllSpaces": false
    },
    "output": {
      "ready": false,
      "storagePath": "sample",
      "sourceCount": 0,
      "nodeCount": 0,
      "edgeCount": 0,
      "issueCount": 0,
      "extractionCount": 0,
      "jobRunCount": 0,
      "refinementTaskCount": 0,
      "usageCount": 0,
      "candidateCount": 0,
      "reportCount": 0,
      "scheduleCount": 0
    }
  },
  "knowledge.usage.list": {
    "input": {
      "limit": 0,
      "targetKind": "sample",
      "targetId": "sample",
      "usageKind": "sample"
    },
    "output": {
      "usage": [
        {
          "id": "sample",
          "targetKind": "sample",
          "targetId": "sample",
          "usageKind": "sample",
          "task": "sample",
          "sessionId": "sample",
          "score": 0,
          "metadata": {},
          "createdAt": 0
        }
      ]
    }
  },
  "projectPlanning.decisions.list": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "decisions": [
        {
          "id": "sample",
          "title": "sample",
          "context": "sample",
          "decision": "sample",
          "alternatives": [
            "sample"
          ],
          "reasoning": "sample",
          "consequences": [
            "sample"
          ],
          "status": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.decisions.record": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "decision": {
        "id": "sample",
        "title": "sample",
        "context": "sample",
        "decision": "sample",
        "alternatives": [
          "sample"
        ],
        "reasoning": "sample",
        "consequences": [
          "sample"
        ],
        "status": "sample",
        "createdAt": 0
      }
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "decision": {
        "id": "sample",
        "title": "sample",
        "context": "sample",
        "decision": "sample",
        "alternatives": [
          "sample"
        ],
        "reasoning": "sample",
        "consequences": [
          "sample"
        ],
        "status": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.language.get": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "language": {
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "terms": [
          "sample"
        ],
        "ambiguities": [
          "sample"
        ],
        "examples": [
          "sample"
        ],
        "updatedAt": 0,
        "metadata": {}
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.state.get": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "planningId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "state": {
        "id": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "goal": "sample",
        "scope": "sample",
        "knownContext": [
          "sample"
        ],
        "openQuestions": [
          {
            "id": "sample",
            "prompt": "sample",
            "whyItMatters": "sample",
            "recommendedAnswer": "sample",
            "consequence": "sample",
            "status": "sample",
            "answer": "sample",
            "answeredAt": 0,
            "metadata": {}
          }
        ],
        "answeredQuestions": [
          {
            "id": "sample",
            "prompt": "sample",
            "whyItMatters": "sample",
            "recommendedAnswer": "sample",
            "consequence": "sample",
            "status": "sample",
            "answer": "sample",
            "answeredAt": 0,
            "metadata": {}
          }
        ],
        "decisions": [
          {
            "id": "sample",
            "title": "sample",
            "context": "sample",
            "decision": "sample",
            "alternatives": [
              "sample"
            ],
            "reasoning": "sample",
            "consequences": [
              "sample"
            ],
            "status": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          }
        ],
        "assumptions": [
          "sample"
        ],
        "constraints": [
          "sample"
        ],
        "risks": [
          "sample"
        ],
        "tasks": [
          {
            "id": "sample",
            "title": "sample",
            "why": "sample",
            "status": "sample",
            "dependencies": [
              "sample"
            ],
            "likelyFiles": [
              "sample"
            ],
            "verification": [
              "sample"
            ],
            "canRunConcurrently": false,
            "needsReview": false,
            "blockedOnUserInput": false,
            "recommendedAgent": "sample",
            "metadata": {}
          }
        ],
        "dependencies": [
          "sample"
        ],
        "verificationGates": [
          "sample"
        ],
        "agentAssignments": [
          "sample"
        ],
        "readiness": "sample",
        "readinessAssessment": {
          "basis": "native-structure-and-owner-approval",
          "semanticAssessment": "specified"
        },
        "executionApproved": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "revision": {
        "sourceId": "sample",
        "generation": "sample"
      },
      "source": {
        "id": "sample",
        "connectorId": "sample",
        "sourceType": "url",
        "title": "sample",
        "sourceUri": "sample",
        "canonicalUri": "sample",
        "summary": "sample",
        "description": "sample",
        "tags": [
          "sample"
        ],
        "folderPath": "sample",
        "status": "sample",
        "artifactId": "sample",
        "contentHash": "sample",
        "lastCrawledAt": 0,
        "crawlError": "sample",
        "sessionId": "sample",
        "metadata": {},
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "projectPlanning.status": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "passiveOnly": false,
      "counts": {},
      "capabilities": [
        "sample"
      ]
    }
  },
  "projectPlanning.workPlan.clearCompleted": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "statuses": [
        "sample"
      ]
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.snapshot": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "status": "sample",
      "parentTaskId": "sample",
      "contractId": "sample",
      "owner": "sample",
      "limit": 0
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ],
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "updatedAt": 0
    }
  },
  "projectPlanning.workPlan.task.create": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "task": {
        "taskId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0
      }
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.delete": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "taskId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.get": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "taskId": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      }
    }
  },
  "projectPlanning.workPlan.task.status": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "taskId": "sample",
      "status": "sample",
      "reason": "sample",
      "source": "sample"
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.task.update": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "taskId": "sample",
      "patch": {}
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "projectPlanning.workPlan.tasks.list": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "status": "sample",
      "parentTaskId": "sample",
      "contractId": "sample",
      "owner": "sample",
      "limit": 0
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "revision": 0,
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ],
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "updatedAt": 0
    }
  },
  "projectPlanning.workPlan.tasks.reorder": {
    "input": {
      "workingDirectory": "sample",
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "orderedTaskIds": [
        "sample"
      ]
    },
    "output": {
      "ok": false,
      "projectId": "sample",
      "knowledgeSpaceId": "sample",
      "workPlanId": "sample",
      "changed": false,
      "revision": 0,
      "updatedAt": 0,
      "counts": {
        "total": 0,
        "pending": 0,
        "in_progress": 0,
        "blocked": 0,
        "done": 0,
        "failed": 0,
        "cancelled": 0
      },
      "task": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "previousTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "deletedTask": {
        "taskId": "sample",
        "projectId": "sample",
        "knowledgeSpaceId": "sample",
        "title": "sample",
        "notes": "sample",
        "owner": "sample",
        "status": "sample",
        "priority": 0,
        "order": 0,
        "source": "sample",
        "tags": [
          "sample"
        ],
        "parentTaskId": "sample",
        "contractId": "sample",
        "phaseId": "sample",
        "agentId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "decisionId": "sample",
        "sourceMessageId": "sample",
        "linkedArtifactIds": [
          "sample"
        ],
        "linkedSourceIds": [
          "sample"
        ],
        "linkedNodeIds": [
          "sample"
        ],
        "originSurface": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "completedAt": 0,
        "metadata": {}
      },
      "clearedTaskIds": [
        "sample"
      ],
      "reclaimedTaskIds": [
        "sample"
      ],
      "tasks": [
        {
          "taskId": "sample",
          "projectId": "sample",
          "knowledgeSpaceId": "sample",
          "title": "sample",
          "notes": "sample",
          "owner": "sample",
          "status": "sample",
          "priority": 0,
          "order": 0,
          "source": "sample",
          "tags": [
            "sample"
          ],
          "parentTaskId": "sample",
          "contractId": "sample",
          "phaseId": "sample",
          "agentId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "decisionId": "sample",
          "sourceMessageId": "sample",
          "linkedArtifactIds": [
            "sample"
          ],
          "linkedSourceIds": [
            "sample"
          ],
          "linkedNodeIds": [
            "sample"
          ],
          "originSurface": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "completedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "mcp.config.get": {
    "input": {},
    "output": {
      "locations": [
        {
          "scope": "sample",
          "kind": "sample",
          "path": "sample",
          "writable": false
        }
      ],
      "servers": [
        {
          "name": "sample",
          "command": "sample",
          "url": "sample",
          "args": [
            "sample"
          ],
          "envKeys": [
            "sample"
          ],
          "headerKeys": [
            "sample"
          ],
          "clientMetadataUrl": "sample",
          "role": "sample",
          "trustMode": "sample",
          "allowedPaths": [
            "sample"
          ],
          "allowedHosts": [
            "sample"
          ],
          "deniedTools": [
            "sample"
          ],
          "allowedTools": [
            "sample"
          ],
          "source": {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        }
      ],
      "heldForTrust": [
        "sample"
      ]
    }
  },
  "mcp.servers.list": {
    "input": {},
    "output": {
      "servers": [
        {
          "name": "sample",
          "connected": false,
          "transport": "stdio",
          "protocolVersion": "sample",
          "protocolEra": "modern",
          "phase": "idle",
          "lastError": "sample",
          "reconnect": {
            "state": "configured",
            "attempt": 0,
            "maxAttempts": 0,
            "nextAttemptAt": 0,
            "stoppedReason": "sample"
          }
        }
      ],
      "security": [
        {}
      ],
      "sandboxBindings": [
        {}
      ]
    }
  },
  "mcp.servers.oauth.authenticate": {
    "input": {
      "serverName": "sample",
      "serverUrl": "sample",
      "clientId": "sample",
      "clientSecret": "sample",
      "clientMetadataUrl": "sample",
      "clientName": "sample",
      "scopes": [
        "sample"
      ],
      "timeoutMs": 0,
      "reconnect": false
    },
    "output": {
      "serverName": "sample",
      "authorizationUrl": "sample",
      "issuer": "sample",
      "redirectUri": "sample",
      "pending": false
    }
  },
  "mcp.servers.oauth.discovery.get": {
    "input": {
      "serverName": "sample"
    },
    "output": {
      "serverName": "sample",
      "discovery": {
        "resourceUrl": "sample",
        "challenge": {
          "scheme": "sample",
          "resourceMetadataUrl": "sample",
          "scope": "sample",
          "realm": "sample",
          "error": "sample",
          "errorDescription": "sample",
          "raw": "sample"
        },
        "resourceMetadataUrl": "sample",
        "resourceMetadata": {
          "resource": "sample",
          "authorization_servers": [
            "sample"
          ],
          "scopes_supported": [
            "sample"
          ],
          "bearer_methods_supported": [
            "sample"
          ],
          "resource_documentation": "sample"
        },
        "authorizationServerUrl": "sample",
        "authorizationServerMetadataUrl": "sample",
        "authorizationServer": {
          "issuer": "sample",
          "authorization_endpoint": "sample",
          "token_endpoint": "sample",
          "registration_endpoint": "sample",
          "revocation_endpoint": "sample",
          "jwks_uri": "sample",
          "scopes_supported": [
            "sample"
          ],
          "response_types_supported": [
            "sample"
          ],
          "grant_types_supported": [
            "sample"
          ],
          "code_challenge_methods_supported": [
            "sample"
          ],
          "token_endpoint_auth_methods_supported": [
            "sample"
          ],
          "authorization_response_iss_parameter_supported": false,
          "client_id_metadata_document_supported": false
        },
        "pkceSupported": false,
        "supportsDynamicClientRegistration": false,
        "scopes": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.quarantine.accept": {
    "input": {
      "serverName": "sample"
    },
    "output": {
      "serverName": "sample",
      "accepted": false
    }
  },
  "mcp.servers.reload": {
    "input": {},
    "output": {
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.remove": {
    "input": {
      "serverName": "sample",
      "scope": "project"
    },
    "output": {
      "scope": "project",
      "path": "sample",
      "removed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.reveal": {
    "input": {},
    "output": {
      "locations": [
        {
          "scope": "sample",
          "kind": "sample",
          "path": "sample",
          "writable": false
        }
      ],
      "servers": [
        {
          "name": "sample",
          "command": "sample",
          "url": "sample",
          "args": [
            "sample"
          ],
          "envKeys": [
            "sample"
          ],
          "env": {},
          "headerKeys": [
            "sample"
          ],
          "headers": {},
          "clientMetadataUrl": "sample",
          "role": "sample",
          "trustMode": "sample",
          "allowedPaths": [
            "sample"
          ],
          "allowedHosts": [
            "sample"
          ],
          "deniedTools": [
            "sample"
          ],
          "allowedTools": [
            "sample"
          ],
          "source": {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        }
      ]
    }
  },
  "mcp.servers.role.set": {
    "input": {
      "serverName": "sample",
      "role": "general"
    },
    "output": {
      "serverName": "sample",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.block": {
    "input": {
      "serverName": "sample",
      "toolName": "sample"
    },
    "output": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.exempt": {
    "input": {
      "serverName": "sample",
      "toolName": "sample"
    },
    "output": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.repin": {
    "input": {
      "serverName": "sample"
    },
    "output": {
      "serverName": "sample",
      "pins": {
        "serverName": "sample",
        "endpoint": "sample",
        "updatedAt": 0,
        "tools": {}
      }
    }
  },
  "mcp.servers.tools.unblock": {
    "input": {
      "serverName": "sample",
      "toolName": "sample"
    },
    "output": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.tools.unexempt": {
    "input": {
      "serverName": "sample",
      "toolName": "sample"
    },
    "output": {
      "serverName": "sample",
      "toolName": "sample",
      "rule": "block",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.trust.set": {
    "input": {
      "serverName": "sample",
      "trustMode": "constrained"
    },
    "output": {
      "serverName": "sample",
      "scope": "project",
      "path": "sample",
      "changed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.servers.upsert": {
    "input": {
      "scope": "project",
      "server": {
        "command": "sample"
      }
    },
    "output": {
      "scope": "project",
      "path": "sample",
      "removed": false,
      "reload": {
        "added": 0,
        "changed": 0,
        "removed": 0,
        "unchanged": 0,
        "servers": [
          {
            "name": "sample",
            "action": "added",
            "connected": false
          }
        ]
      },
      "config": {
        "locations": [
          {
            "scope": "sample",
            "kind": "sample",
            "path": "sample",
            "writable": false
          }
        ],
        "servers": [
          {
            "name": "sample",
            "command": "sample",
            "url": "sample",
            "args": [
              "sample"
            ],
            "envKeys": [
              "sample"
            ],
            "headerKeys": [
              "sample"
            ],
            "clientMetadataUrl": "sample",
            "role": "sample",
            "trustMode": "sample",
            "allowedPaths": [
              "sample"
            ],
            "allowedHosts": [
              "sample"
            ],
            "deniedTools": [
              "sample"
            ],
            "allowedTools": [
              "sample"
            ],
            "source": {
              "scope": "sample",
              "kind": "sample",
              "path": "sample",
              "writable": false
            }
          }
        ],
        "heldForTrust": [
          "sample"
        ]
      }
    }
  },
  "mcp.tools.drifted.list": {
    "input": {
      "server": "sample"
    },
    "output": {
      "driftedTools": [
        {
          "serverName": "sample",
          "endpoint": "sample",
          "toolName": "sample",
          "expectedHash": "sample",
          "actualHash": "sample",
          "detectedAt": 0
        }
      ]
    }
  },
  "mcp.tools.list": {
    "input": {},
    "output": {
      "tools": [
        {
          "qualifiedName": "sample",
          "serverName": "sample",
          "toolName": "sample",
          "description": "sample"
        }
      ]
    }
  },
  "media.analyze": {
    "input": {
      "artifact": {
        "id": "sample",
        "artifactId": "sample",
        "mimeType": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "metadata": {}
      }
    },
    "output": {
      "providerId": "sample",
      "description": "sample",
      "labels": [
        "sample"
      ],
      "text": "sample",
      "metadata": {}
    }
  },
  "media.collect": {
    "input": {
      "providerId": "sample",
      "taskId": "sample",
      "resume": {},
      "waitSeconds": 0
    },
    "output": {
      "providerId": "sample",
      "artifacts": [
        {
          "id": "sample",
          "artifactId": "sample",
          "mimeType": "sample",
          "dataBase64": "sample",
          "uri": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ],
      "metadata": {},
      "pending": {
        "providerId": "sample",
        "taskId": "sample",
        "resume": {}
      }
    }
  },
  "media.generate": {
    "input": {
      "providerId": "sample",
      "prompt": "sample",
      "outputMimeType": "sample",
      "modelId": "sample",
      "options": {},
      "metadata": {}
    },
    "output": {
      "providerId": "sample",
      "artifacts": [
        {
          "id": "sample",
          "artifactId": "sample",
          "mimeType": "sample",
          "dataBase64": "sample",
          "uri": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        }
      ],
      "metadata": {},
      "pending": {
        "providerId": "sample",
        "taskId": "sample",
        "resume": {}
      }
    }
  },
  "media.providers.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ]
        }
      ]
    }
  },
  "media.transform": {
    "input": {
      "providerId": "sample",
      "artifact": {
        "id": "sample",
        "artifactId": "sample",
        "mimeType": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "metadata": {}
      },
      "operation": "sample",
      "outputMimeType": "sample",
      "options": {},
      "metadata": {}
    },
    "output": {
      "providerId": "sample",
      "artifact": {
        "id": "sample",
        "artifactId": "sample",
        "mimeType": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "filename": "sample",
        "sizeBytes": 0,
        "sha256": "sample",
        "acquisitionMode": "inline-data",
        "fetchMode": "not-applicable",
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "multimodal.analyze": {
    "input": {
      "artifact": {
        "artifactId": "sample",
        "mimeType": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "allowPrivateHosts": false,
        "filename": "sample",
        "metadata": {}
      }
    },
    "output": {
      "analysis": {
        "id": "sample",
        "kind": "sample",
        "artifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "providerIds": [
          "sample"
        ],
        "summary": "sample",
        "text": "sample",
        "labels": [
          "sample"
        ],
        "entities": [
          "sample"
        ],
        "segments": [
          {
            "kind": "sample",
            "title": "sample",
            "text": "sample",
            "startMs": 0,
            "endMs": 0,
            "confidence": 0,
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "packet": {
        "detail": "sample",
        "budgetLimit": 0,
        "estimatedTokens": 0,
        "rendered": "sample",
        "highlights": [
          "sample"
        ]
      },
      "writeback": {
        "state": "done",
        "value": {
          "analysisArtifact": {
            "id": "sample",
            "kind": "sample",
            "mimeType": "sample",
            "filename": "sample",
            "sizeBytes": 0,
            "sha256": "sample",
            "createdAt": 0,
            "expiresAt": 0,
            "sourceUri": "sample",
            "acquisitionMode": "inline-data",
            "fetchMode": "not-applicable",
            "metadata": {}
          },
          "knowledgeSourceId": "sample",
          "metadata": {}
        },
        "refusal": {
          "code": "sample",
          "state": "sample",
          "reason": "sample",
          "next": [
            "sample"
          ],
          "retryable": false
        }
      }
    }
  },
  "multimodal.packet": {
    "input": {
      "analysis": {
        "id": "sample",
        "kind": "sample",
        "artifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "providerIds": [
          "sample"
        ],
        "summary": "sample",
        "text": "sample",
        "labels": [
          "sample"
        ],
        "entities": [
          "sample"
        ],
        "segments": [
          {
            "kind": "sample",
            "title": "sample",
            "text": "sample",
            "startMs": 0,
            "endMs": 0,
            "confidence": 0,
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "detail": "compact",
      "budgetLimit": 0
    },
    "output": {
      "packet": {
        "detail": "sample",
        "budgetLimit": 0,
        "estimatedTokens": 0,
        "rendered": "sample",
        "highlights": [
          "sample"
        ]
      }
    }
  },
  "multimodal.providers.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "transport": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "metadata": {}
        }
      ]
    }
  },
  "multimodal.status": {
    "input": {},
    "output": {
      "enabled": false,
      "providerCount": 0,
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "transport": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "metadata": {}
        }
      ],
      "note": "sample"
    }
  },
  "multimodal.writeback": {
    "input": {
      "analysis": {
        "id": "sample",
        "kind": "sample",
        "artifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "providerIds": [
          "sample"
        ],
        "summary": "sample",
        "text": "sample",
        "labels": [
          "sample"
        ],
        "entities": [
          "sample"
        ],
        "segments": [
          {
            "kind": "sample",
            "title": "sample",
            "text": "sample",
            "startMs": 0,
            "endMs": 0,
            "confidence": 0,
            "metadata": {}
          }
        ],
        "metadata": {}
      },
      "sessionId": "sample",
      "title": "sample",
      "tags": [
        "sample"
      ],
      "folderPath": "sample",
      "metadata": {}
    },
    "output": {
      "writeback": {
        "analysisArtifact": {
          "id": "sample",
          "kind": "sample",
          "mimeType": "sample",
          "filename": "sample",
          "sizeBytes": 0,
          "sha256": "sample",
          "createdAt": 0,
          "expiresAt": 0,
          "sourceUri": "sample",
          "acquisitionMode": "inline-data",
          "fetchMode": "not-applicable",
          "metadata": {}
        },
        "knowledgeSourceId": "sample",
        "metadata": {}
      }
    }
  },
  "memory.consolidation.decide": {
    "input": {
      "proposalId": "sample",
      "action": "keep-first"
    },
    "output": {
      "decided": false,
      "proposalId": "sample",
      "action": "sample",
      "changed": [
        "sample"
      ],
      "removed": [
        "sample"
      ],
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ]
      }
    }
  },
  "memory.consolidation.receipts": {
    "input": {},
    "output": {
      "receipts": [
        {
          "runId": "sample",
          "ranAt": "sample",
          "trigger": "sample",
          "idle": false,
          "scanned": 0,
          "merged": [
            {}
          ],
          "archived": [
            {}
          ],
          "decayed": [
            {}
          ],
          "proposed": [
            {
              "kind": "contradiction",
              "ids": [
                "sample"
              ],
              "route": "sample",
              "reason": "sample"
            }
          ],
          "usageSignalAvailable": false,
          "note": "sample"
        }
      ],
      "pendingProposals": [
        {
          "id": "sample",
          "kind": "contradiction",
          "ids": [
            "sample"
          ],
          "route": "sample",
          "reason": "sample"
        }
      ],
      "decidedProposalCount": 0
    }
  },
  "memory.doctor": {
    "input": {},
    "output": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      },
      "embeddings": {
        "activeProviderId": "sample",
        "providers": [
          {
            "id": "sample",
            "label": "sample",
            "state": "healthy",
            "dimensions": 0,
            "configured": false,
            "deterministic": false,
            "detail": "sample",
            "metadata": {}
          }
        ],
        "asyncProviders": [
          "sample"
        ],
        "syncProviders": [
          "sample"
        ],
        "warnings": [
          "sample"
        ]
      },
      "checkedAt": 0
    }
  },
  "memory.embeddings.default.set": {
    "input": {
      "providerId": "sample"
    },
    "output": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      },
      "embeddings": {
        "activeProviderId": "sample",
        "providers": [
          {
            "id": "sample",
            "label": "sample",
            "state": "healthy",
            "dimensions": 0,
            "configured": false,
            "deterministic": false,
            "detail": "sample",
            "metadata": {}
          }
        ],
        "asyncProviders": [
          "sample"
        ],
        "syncProviders": [
          "sample"
        ],
        "warnings": [
          "sample"
        ]
      },
      "checkedAt": 0
    }
  },
  "memory.projections.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "projection": {
        "id": "sample",
        "filename": "sample",
        "scope": "session",
        "cls": "decision",
        "summary": "sample",
        "tags": [
          "sample"
        ],
        "confidence": 0,
        "reviewState": "fresh",
        "validFrom": 0,
        "validUntil": 0,
        "status": "active"
      },
      "markdown": "sample"
    }
  },
  "memory.projections.list": {
    "input": {},
    "output": {
      "projections": [
        {
          "id": "sample",
          "filename": "sample",
          "scope": "session",
          "cls": "decision",
          "summary": "sample",
          "tags": [
            "sample"
          ],
          "confidence": 0,
          "reviewState": "fresh",
          "validFrom": 0,
          "validUntil": 0,
          "status": "active"
        }
      ]
    }
  },
  "memory.records.add": {
    "input": {
      "id": "sample",
      "cls": "decision",
      "summary": "sample",
      "scope": "session",
      "detail": "sample",
      "tags": [
        "sample"
      ],
      "provenance": [
        {
          "kind": "session",
          "ref": "sample",
          "label": "sample"
        }
      ],
      "review": {
        "state": "fresh",
        "confidence": 0,
        "reviewedBy": "sample",
        "staleReason": "sample"
      }
    },
    "output": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.delete": {
    "input": {
      "id": "sample"
    },
    "output": {
      "id": "sample",
      "deleted": false
    }
  },
  "memory.records.export": {
    "input": {
      "scope": "session",
      "cls": "decision",
      "tags": [
        "sample"
      ],
      "query": "sample",
      "semantic": false,
      "since": 0,
      "reviewState": [
        "fresh"
      ],
      "minConfidence": 0,
      "provenanceKinds": [
        "session"
      ],
      "staleOnly": false,
      "limit": 0,
      "everyProject": false
    },
    "output": {
      "bundle": {
        "schemaVersion": "v1",
        "exportedAt": 0,
        "scope": "session",
        "recordCount": 0,
        "linkCount": 0,
        "records": [
          {
            "id": "sample",
            "scope": "session",
            "project": "sample",
            "cls": "decision",
            "summary": "sample",
            "detail": "sample",
            "tags": [
              "sample"
            ],
            "provenance": [
              {
                "kind": "session",
                "ref": "sample",
                "label": "sample"
              }
            ],
            "reviewState": "fresh",
            "confidence": 0,
            "reviewedAt": 0,
            "reviewedBy": "sample",
            "staleReason": "sample",
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "links": [
          {
            "fromId": "sample",
            "toId": "sample",
            "relation": "sample",
            "createdAt": 0
          }
        ]
      }
    }
  },
  "memory.records.get": {
    "input": {
      "id": "sample"
    },
    "output": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.import": {
    "input": {
      "bundle": {
        "schemaVersion": "v1",
        "exportedAt": 0,
        "scope": "session",
        "recordCount": 0,
        "linkCount": 0,
        "records": [
          {
            "id": "sample",
            "scope": "session",
            "project": "sample",
            "cls": "decision",
            "summary": "sample",
            "detail": "sample",
            "tags": [
              "sample"
            ],
            "provenance": [
              {
                "kind": "session",
                "ref": "sample",
                "label": "sample"
              }
            ],
            "reviewState": "fresh",
            "confidence": 0,
            "reviewedAt": 0,
            "reviewedBy": "sample",
            "staleReason": "sample",
            "createdAt": 0,
            "updatedAt": 0
          }
        ],
        "links": [
          {
            "fromId": "sample",
            "toId": "sample",
            "relation": "sample",
            "createdAt": 0
          }
        ]
      }
    },
    "output": {
      "result": {
        "importedRecords": 0,
        "skippedRecords": 0,
        "importedLinks": 0
      }
    }
  },
  "memory.records.links.add": {
    "input": {
      "id": "sample",
      "toId": "sample",
      "relation": "sample"
    },
    "output": {
      "link": {
        "fromId": "sample",
        "toId": "sample",
        "relation": "sample",
        "createdAt": 0
      }
    }
  },
  "memory.records.links.list": {
    "input": {
      "id": "sample"
    },
    "output": {
      "links": [
        {
          "fromId": "sample",
          "toId": "sample",
          "relation": "sample",
          "createdAt": 0
        }
      ]
    }
  },
  "memory.records.list": {
    "input": {
      "scope": "session",
      "cls": "decision",
      "tags": [
        "sample"
      ],
      "query": "sample",
      "semantic": false,
      "since": 0,
      "reviewState": [
        "fresh"
      ],
      "minConfidence": 0,
      "provenanceKinds": [
        "session"
      ],
      "staleOnly": false,
      "limit": 0,
      "everyProject": false
    },
    "output": {
      "records": [
        {
          "id": "sample",
          "scope": "session",
          "project": "sample",
          "cls": "decision",
          "summary": "sample",
          "detail": "sample",
          "tags": [
            "sample"
          ],
          "provenance": [
            {
              "kind": "session",
              "ref": "sample",
              "label": "sample"
            }
          ],
          "reviewState": "fresh",
          "confidence": 0,
          "reviewedAt": 0,
          "reviewedBy": "sample",
          "staleReason": "sample",
          "createdAt": 0,
          "updatedAt": 0
        }
      ]
    }
  },
  "memory.records.search": {
    "input": {
      "scope": "session",
      "cls": "decision",
      "tags": [
        "sample"
      ],
      "query": "sample",
      "semantic": false,
      "since": 0,
      "reviewState": [
        "fresh"
      ],
      "minConfidence": 0,
      "provenanceKinds": [
        "session"
      ],
      "staleOnly": false,
      "limit": 0,
      "recall": false,
      "everyProject": false
    },
    "output": {
      "records": [
        {
          "id": "sample",
          "scope": "session",
          "project": "sample",
          "cls": "decision",
          "summary": "sample",
          "detail": "sample",
          "tags": [
            "sample"
          ],
          "provenance": [
            {
              "kind": "session",
              "ref": "sample",
              "label": "sample"
            }
          ],
          "reviewState": "fresh",
          "confidence": 0,
          "reviewedAt": 0,
          "reviewedBy": "sample",
          "staleReason": "sample",
          "createdAt": 0,
          "updatedAt": 0
        }
      ],
      "mode": "literal",
      "requestedSemantic": false,
      "indexUnavailableReason": "sample",
      "caveat": "sample",
      "recallFiltered": false,
      "excludedFlaggedCount": 0,
      "excludedBelowFloorCount": 0,
      "totalBeforeRecallFilter": 0,
      "recallFloor": 0
    }
  },
  "memory.records.search-semantic": {
    "input": {
      "scope": "session",
      "cls": "decision",
      "tags": [
        "sample"
      ],
      "query": "sample",
      "semantic": false,
      "since": 0,
      "reviewState": [
        "fresh"
      ],
      "minConfidence": 0,
      "provenanceKinds": [
        "session"
      ],
      "staleOnly": false,
      "limit": 0,
      "everyProject": false
    },
    "output": {
      "results": [
        {
          "record": {
            "id": "sample",
            "scope": "session",
            "project": "sample",
            "cls": "decision",
            "summary": "sample",
            "detail": "sample",
            "tags": [
              "sample"
            ],
            "provenance": [
              {
                "kind": "session",
                "ref": "sample",
                "label": "sample"
              }
            ],
            "reviewState": "fresh",
            "confidence": 0,
            "reviewedAt": 0,
            "reviewedBy": "sample",
            "staleReason": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "distance": 0,
          "similarity": 0,
          "score": 0
        }
      ]
    }
  },
  "memory.records.update": {
    "input": {
      "id": "sample",
      "cls": "decision",
      "scope": "session",
      "summary": "sample",
      "detail": "sample",
      "tags": [
        "sample"
      ],
      "validFrom": 0,
      "validUntil": 0
    },
    "output": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.records.update-review": {
    "input": {
      "id": "sample",
      "state": "fresh",
      "confidence": 0,
      "reviewedBy": "sample",
      "staleReason": "sample"
    },
    "output": {
      "record": {
        "id": "sample",
        "scope": "session",
        "project": "sample",
        "cls": "decision",
        "summary": "sample",
        "detail": "sample",
        "tags": [
          "sample"
        ],
        "provenance": [
          {
            "kind": "session",
            "ref": "sample",
            "label": "sample"
          }
        ],
        "reviewState": "fresh",
        "confidence": 0,
        "reviewedAt": 0,
        "reviewedBy": "sample",
        "staleReason": "sample",
        "createdAt": 0,
        "updatedAt": 0
      }
    }
  },
  "memory.review-queue": {
    "input": {
      "limit": 0,
      "offset": 0,
      "scope": "session"
    },
    "output": {
      "records": [
        {}
      ],
      "total": 0,
      "nextOffset": 0
    }
  },
  "memory.snapshots.list": {
    "input": {},
    "output": {
      "snapshots": [
        {
          "name": "sample",
          "reason": "sample",
          "createdAt": 0,
          "sizeBytes": 0,
          "recordCount": 0
        }
      ]
    }
  },
  "memory.snapshots.restore": {
    "input": {
      "snapshot": "sample",
      "confirm": false
    },
    "output": {
      "restored": "sample",
      "restoredReason": "sample",
      "restoredCreatedAt": 0,
      "recordsBefore": 0,
      "recordsAfter": 0,
      "linksAfter": 0,
      "undoSnapshot": "sample",
      "vectorIndex": "updating"
    }
  },
  "memory.vector.rebuild": {
    "input": {},
    "output": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      }
    }
  },
  "memory.vector.stats": {
    "input": {},
    "output": {
      "vector": {
        "backend": "sqlite-vec",
        "enabled": false,
        "available": false,
        "path": "sample",
        "dimensions": 0,
        "indexedRecords": 0,
        "embeddingProviderId": "sample",
        "embeddingProviderLabel": "sample",
        "embeddingSpace": "sample",
        "awaitingReembed": 0,
        "error": "sample",
        "platformLimitReason": "sample"
      }
    }
  },
  "occasions.acknowledge": {
    "input": {
      "occasionId": "sample",
      "source": "conversation",
      "occurrence": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "reply": "sample",
      "changed": false
    }
  },
  "occasions.answer": {
    "input": {
      "occasionId": "sample",
      "answer": "yes",
      "occurrence": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.confirm": {
    "input": {
      "title": "sample",
      "date": "sample",
      "kind": "gift-giving",
      "person": "sample",
      "recurrence": "annual",
      "leadDays": 0,
      "self": false,
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.conflict.resolve": {
    "input": {
      "occasionId": "sample",
      "keep": "sample",
      "authority": "sample"
    },
    "output": {
      "occasionId": "sample",
      "resolved": false,
      "reason": "sample",
      "dates": [
        "sample"
      ],
      "removed": [
        "sample"
      ],
      "disclosure": "sample"
    }
  },
  "occasions.gifts": {
    "input": {
      "occasionId": "sample"
    },
    "output": {
      "occasionId": "sample",
      "gifts": [
        {
          "occasionId": "sample",
          "occurrence": "sample",
          "recordedAt": 0,
          "landedOn": "sample",
          "notes": "sample"
        }
      ]
    }
  },
  "occasions.interview.answer": {
    "input": {
      "interviewId": "sample",
      "stepId": "sample",
      "text": "sample"
    },
    "output": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.interview.get": {
    "input": {
      "interviewId": "sample"
    },
    "output": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.interview.record": {
    "input": {
      "interviewId": "sample",
      "landedOn": "sample"
    },
    "output": {
      "present": false,
      "interview": {
        "interviewId": "sample",
        "occasionId": "sample",
        "occurrence": "sample",
        "steps": [
          {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          }
        ],
        "nextStep": {
          "id": "sample",
          "prompt": "sample",
          "opensFrom": "sample"
        },
        "complete": false,
        "landedOn": "sample"
      }
    }
  },
  "occasions.list": {
    "input": {},
    "output": {
      "provenance": "classic",
      "subjectAssessment": "not-evaluated",
      "today": "sample",
      "timezone": "sample",
      "occasions": [
        {
          "occasion": {
            "id": "sample",
            "title": "sample",
            "date": {
              "kind": "recurring",
              "year": 0,
              "month": 0,
              "day": 0
            },
            "recurrence": "annual",
            "kind": "gift-giving",
            "person": "sample",
            "selfDeclared": false,
            "subject": "owner",
            "leadDays": 0,
            "mirrored": false,
            "extras": [
              "sample"
            ],
            "lineIndex": 0,
            "text": "sample"
          },
          "nextOccurrence": "sample",
          "daysUntil": 0,
          "leadDays": 0,
          "inLeadWindow": false,
          "answer": "yes",
          "mirrored": false
        }
      ],
      "unparsed": [
        {
          "lineIndex": 0,
          "text": "sample",
          "reason": "sample"
        }
      ],
      "conflicts": [
        {
          "occasionId": "sample",
          "title": "sample",
          "dates": [
            "sample"
          ],
          "lineIndexes": [
            0
          ]
        }
      ]
    }
  },
  "occasions.pending": {
    "input": {},
    "output": {
      "provenance": "classic",
      "semanticAssessment": "not-evaluated",
      "open": [
        {
          "occasionId": "sample",
          "title": "sample",
          "person": "sample",
          "kind": "gift-giving",
          "proximity": "approaching",
          "subject": "owner",
          "acknowledged": false
        }
      ],
      "today": "sample",
      "nudge": {
        "id": "sample",
        "raisedAt": 0,
        "subjects": [
          {
            "occasionId": "sample",
            "title": "sample",
            "person": "sample",
            "kind": "gift-giving",
            "proximity": "approaching",
            "subject": "owner",
            "acknowledged": false
          }
        ],
        "message": "sample",
        "answerable": false
      },
      "conflicts": [
        {
          "occasionId": "sample",
          "message": "sample"
        }
      ],
      "acknowledged": [
        {
          "occasionId": "sample",
          "title": "sample",
          "person": "sample",
          "kind": "gift-giving",
          "proximity": "approaching",
          "subject": "owner",
          "acknowledged": false
        }
      ],
      "interviews": [
        {
          "interviewId": "sample",
          "occasionId": "sample",
          "occurrence": "sample",
          "steps": [
            {
              "id": "sample",
              "prompt": "sample",
              "opensFrom": "sample"
            }
          ],
          "nextStep": {
            "id": "sample",
            "prompt": "sample",
            "opensFrom": "sample"
          },
          "complete": false,
          "landedOn": "sample"
        }
      ]
    }
  },
  "occasions.plans.confirm": {
    "input": {
      "title": "sample",
      "from": "sample",
      "to": "sample",
      "away": false,
      "destination": "sample",
      "details": [
        "sample"
      ],
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.plans.list": {
    "input": {},
    "output": {
      "today": "sample",
      "plans": [
        {
          "id": "sample",
          "title": "sample",
          "from": "sample",
          "to": "sample",
          "away": false,
          "destination": "sample",
          "extras": [
            "sample"
          ],
          "lineIndex": 0,
          "text": "sample"
        }
      ],
      "unparsed": [
        {
          "lineIndex": 0,
          "text": "sample",
          "reason": "sample"
        }
      ],
      "awayNow": {
        "id": "sample",
        "title": "sample",
        "from": "sample",
        "to": "sample",
        "away": false,
        "destination": "sample",
        "extras": [
          "sample"
        ],
        "lineIndex": 0,
        "text": "sample"
      }
    }
  },
  "occasions.plans.propose": {
    "input": {
      "title": "sample",
      "from": "sample",
      "to": "sample",
      "away": false,
      "destination": "sample",
      "details": [
        "sample"
      ]
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "line": "sample",
      "confirmation": "sample",
      "needsKind": false,
      "conflictsWith": [
        "sample"
      ],
      "occasionId": "sample"
    }
  },
  "occasions.plans.remove": {
    "input": {
      "planId": "sample",
      "planFrom": "sample",
      "confirmed": false,
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.plans.update": {
    "input": {
      "planId": "sample",
      "planFrom": "sample",
      "title": "sample",
      "from": "sample",
      "to": "sample",
      "away": false,
      "destination": "sample",
      "details": [
        "sample"
      ],
      "confirmed": false,
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "written": false,
      "proposal": {
        "ok": false,
        "reason": "sample",
        "line": "sample",
        "replaces": "sample",
        "confirmation": "sample",
        "unchanged": false
      }
    }
  },
  "occasions.propose": {
    "input": {
      "title": "sample",
      "date": "sample",
      "kind": "gift-giving",
      "person": "sample",
      "recurrence": "annual",
      "leadDays": 0,
      "self": false
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "line": "sample",
      "confirmation": "sample",
      "needsKind": false,
      "conflictsWith": [
        "sample"
      ],
      "occasionId": "sample"
    }
  },
  "occasions.remove": {
    "input": {
      "occasionId": "sample",
      "confirmed": false,
      "line": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "removedLine": "sample",
      "stillDeclaredBy": 0
    }
  },
  "occasions.state": {
    "input": {},
    "output": {
      "path": "sample",
      "acknowledgements": 0,
      "giftRecords": 0,
      "openItems": 0,
      "interviews": 0,
      "mirrors": 0,
      "attributions": 0,
      "lastSweep": {
        "sweptAt": 0,
        "expiredAcknowledgements": 0,
        "orphanedRecords": 0,
        "expiredOpenItems": 0,
        "agedGiftRecords": 0,
        "droppedInterviews": 0,
        "staleMirrors": 0
      },
      "corruption": "sample"
    }
  },
  "occasions.sweep": {
    "input": {},
    "output": {
      "provenance": "classic",
      "semanticAssessment": "not-evaluated",
      "ranAt": 0,
      "today": "sample",
      "hold": "sample",
      "nudge": {
        "id": "sample",
        "raisedAt": 0,
        "subjects": [
          {
            "occasionId": "sample",
            "title": "sample",
            "person": "sample",
            "kind": "gift-giving",
            "proximity": "approaching",
            "subject": "owner",
            "acknowledged": false
          }
        ],
        "message": "sample",
        "answerable": false
      },
      "conflictMessages": [
        "sample"
      ],
      "resumedInterviews": [
        "sample"
      ],
      "delivered": false,
      "deliveryChannel": "sample",
      "deliveryId": "sample",
      "deliveries": [
        {
          "channel": "sample",
          "delivered": false,
          "deliveryId": "sample",
          "failure": "sample"
        }
      ],
      "mirrored": 0,
      "housekeeping": {
        "sweptAt": 0,
        "expiredAcknowledgements": 0,
        "orphanedRecords": 0,
        "expiredOpenItems": 0,
        "agedGiftRecords": 0,
        "droppedInterviews": 0,
        "staleMirrors": 0
      }
    }
  },
  "occasions.update": {
    "input": {
      "occasionId": "sample",
      "title": "sample",
      "date": "sample",
      "kind": "gift-giving",
      "person": "sample",
      "recurrence": "annual",
      "leadDays": 0,
      "self": false,
      "confirmed": false,
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "occasionId": "sample",
      "disclosure": "sample",
      "droppedRecords": 0,
      "written": false,
      "proposal": {
        "ok": false,
        "reason": "sample",
        "line": "sample",
        "replaces": "sample",
        "confirmation": "sample",
        "unchanged": false
      }
    }
  },
  "pairing.handoff.complete": {
    "input": {
      "accept": {
        "notifications": {
          "endpoint": "sample",
          "keys": {
            "p256dh": "sample",
            "auth": "sample"
          },
          "deviceId": "sample"
        },
        "relay": false,
        "passkey": {
          "rpId": "sample",
          "origin": "sample",
          "credentialId": "sample",
          "publicKeyCose": "sample"
        }
      }
    },
    "output": {
      "results": [
        {
          "kind": "sample",
          "status": "sample",
          "detail": "sample"
        }
      ]
    }
  },
  "pairing.handoff.create": {
    "input": {
      "name": "sample",
      "offers": [
        "sample"
      ],
      "fromSharedToken": false,
      "forThisMachine": false,
      "serveToNetwork": false
    },
    "output": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      },
      "offers": [
        {
          "kind": "sample",
          "available": false,
          "vapidPublicKey": "sample"
        }
      ],
      "fragment": "sample",
      "deepLink": "sample",
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.outsideAgent.issue": {
    "input": {
      "confirm": false,
      "project": "sample"
    },
    "output": {
      "id": "sample",
      "token": "sample",
      "name": "sample"
    }
  },
  "pairing.posture.get": {
    "input": {
      "origin": "sample"
    },
    "output": {
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.serve.network": {
    "input": {},
    "output": {
      "posture": {
        "origin": "sample",
        "scheme": "sample",
        "privateNetwork": false,
        "secureContext": false,
        "notice": "sample",
        "capabilities": [
          {
            "capability": "sample",
            "available": false,
            "reason": "sample"
          }
        ],
        "reach": {
          "otherDevices": false,
          "reason": "sample",
          "fix": "sample",
          "steps": [
            {
              "state": "done",
              "text": "sample",
              "detail": "sample",
              "command": false
            }
          ]
        }
      }
    }
  },
  "pairing.tokens.create": {
    "input": {
      "name": "sample",
      "attemptId": "sample",
      "client": "agent",
      "scopes": [
        "sample"
      ]
    },
    "output": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      }
    }
  },
  "pairing.tokens.delete": {
    "input": {
      "id": "sample"
    },
    "output": {
      "id": "sample",
      "revoked": false,
      "alsoRevoked": [
        "sample"
      ]
    }
  },
  "pairing.tokens.list": {
    "input": null,
    "output": {
      "tokens": [
        {
          "id": "sample",
          "name": "sample",
          "createdAt": 0,
          "lastSeenAt": 0,
          "mintedBy": "sample",
          "client": "agent",
          "scopes": [
            "sample"
          ],
          "origin": "owner-pairing",
          "waitingForFirstUse": false
        }
      ],
      "legacySharedRevoked": false
    }
  },
  "pairing.tokens.migrate": {
    "input": {
      "name": "sample",
      "attemptId": "sample"
    },
    "output": {
      "token": {
        "id": "sample",
        "name": "sample",
        "token": "sample",
        "createdAt": 0
      }
    }
  },
  "pairing.tokens.rename": {
    "input": {
      "id": "sample",
      "name": "sample"
    },
    "output": {
      "id": "sample",
      "renamed": false
    }
  },
  "pairing.tokens.revokeShared": {
    "input": null,
    "output": {
      "legacySharedRevoked": false
    }
  },
  "panels.list": {
    "input": {},
    "output": {
      "panels": [
        {
          "id": "sample",
          "name": "sample",
          "category": "sample",
          "description": "sample",
          "open": false
        }
      ]
    }
  },
  "panels.open": {
    "input": {
      "id": "sample",
      "pane": "sample"
    },
    "output": {
      "opened": false,
      "id": "sample",
      "pane": "top"
    }
  },
  "payments.budget.status": {
    "input": {},
    "output": {
      "enabled": false,
      "dayKey": "sample",
      "timezone": "sample",
      "currency": "sample",
      "item": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "overage": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "tolerance": {
        "limit": 0,
        "spent": 0,
        "reserved": 0,
        "remaining": 0
      },
      "earlierSpend": [
        {
          "currency": "sample",
          "item": 0,
          "overage": 0,
          "tolerance": 0
        }
      ],
      "reservationCount": 0,
      "isPaymentsLeader": false,
      "stopped": {
        "store": "sample",
        "reason": "sample",
        "path": "sample",
        "message": "sample"
      }
    }
  },
  "payments.cards.create": {
    "input": {
      "label": "sample",
      "kind": "virtual",
      "number": "sample",
      "expiryMonth": 0,
      "expiryYear": 0,
      "cvv": "sample",
      "cardholderName": "sample",
      "issuerCapMinorUnits": 0
    },
    "output": {
      "card": {
        "id": "sample",
        "label": "sample",
        "brand": "sample",
        "last4": "sample",
        "kind": "virtual",
        "expiryMonth": 0,
        "expiryYear": 0,
        "issuerCapMinorUnits": 0,
        "addedAt": "sample",
        "materialComplete": false
      }
    }
  },
  "payments.cards.delete": {
    "input": {
      "id": "sample"
    },
    "output": {
      "id": "sample",
      "deleted": false,
      "secretsCleared": 0
    }
  },
  "payments.cards.list": {
    "input": {},
    "output": {
      "cards": [
        {
          "id": "sample",
          "label": "sample",
          "brand": "sample",
          "last4": "sample",
          "kind": "virtual",
          "expiryMonth": 0,
          "expiryYear": 0,
          "issuerCapMinorUnits": 0,
          "addedAt": "sample",
          "materialComplete": false
        }
      ],
      "defaultCardId": "sample"
    }
  },
  "payments.checkout.approve": {
    "input": {
      "confirm": false,
      "merchantDomain": "sample",
      "item": "sample",
      "amount": "sample"
    },
    "output": {
      "approved": false,
      "action": "sample",
      "merchantDomain": "sample",
      "item": "sample",
      "amount": "sample",
      "currency": "sample",
      "expiresAt": "sample"
    }
  },
  "payments.checkout.begin": {
    "input": {
      "requestId": "sample",
      "sessionId": "sample",
      "pageId": "sample",
      "merchantDomain": "sample",
      "checkoutUrl": "sample",
      "item": "sample",
      "cardId": "sample",
      "merchantDiscovered": false,
      "requestedLines": [
        {
          "label": "sample",
          "quantity": 0
        }
      ],
      "lines": [
        {
          "label": "sample",
          "quantity": "sample",
          "unitPrice": "sample"
        }
      ],
      "tax": "sample",
      "fees": [
        {
          "label": "sample",
          "amount": "sample"
        }
      ],
      "discounts": [
        {
          "label": "sample",
          "amount": "sample"
        }
      ],
      "shippingOptions": [
        {
          "label": "sample",
          "cost": "sample"
        }
      ],
      "statedTotal": "sample",
      "currency": "sample",
      "orderSummaryText": "sample",
      "cardFields": [
        {
          "field": "number",
          "ref": "sample"
        }
      ],
      "addressFields": [
        {
          "kind": "shipping",
          "field": "name",
          "ref": "sample"
        }
      ],
      "shippingTargets": [
        "sample"
      ],
      "placeOrderTarget": "sample",
      "preferredTier": "normal",
      "expirySeparator": "sample",
      "twoDigitYear": false,
      "askedInSession": "sample",
      "standingId": "sample",
      "requestedMax": "sample"
    },
    "output": {
      "outcome": "sample",
      "purchaseId": "sample",
      "reason": "sample",
      "merchantOrderId": "sample",
      "totalMinorUnits": 0,
      "currency": "sample",
      "shippingTierUsed": "sample",
      "steppedDown": false,
      "challengeStep": "sample"
    }
  },
  "payments.purchase.approve": {
    "input": {
      "purchaseId": "sample",
      "windowId": "sample",
      "confirm": false
    },
    "output": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.cancel": {
    "input": {
      "purchaseId": "sample",
      "windowId": "sample",
      "confirm": false
    },
    "output": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.deny": {
    "input": {
      "purchaseId": "sample",
      "windowId": "sample",
      "confirm": false
    },
    "output": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": false,
      "answer": "approve"
    }
  },
  "payments.purchase.reconcile": {
    "input": {
      "purchaseId": "sample",
      "operationId": "sample",
      "outcome": "purchased",
      "inspectedMerchantHistory": true,
      "confirm": true
    },
    "output": {
      "purchaseId": "sample",
      "operationId": "sample",
      "state": "accepted",
      "phase": "deciding",
      "createdAtMs": 0,
      "updatedAtMs": 0,
      "outcome": "sample",
      "totalMinorUnits": 0,
      "currency": "AAA",
      "reason": "sample",
      "challengeStep": "sample",
      "exceeded": {
        "limit": "daily-item-budget",
        "setting": "sample",
        "availableMinorUnits": 0,
        "neededMinorUnits": 0,
        "excessMinorUnits": 0,
        "unset": false
      }
    }
  },
  "payments.purchase.securityCode": {
    "input": {
      "purchaseId": "sample",
      "windowId": "sample",
      "code": "sample",
      "confirm": false
    },
    "output": {
      "purchaseId": "sample",
      "windowId": "sample",
      "accepted": true
    }
  },
  "payments.purchase.status": {
    "input": {
      "purchaseId": "sample"
    },
    "output": {
      "windows": [
        {
          "purchaseId": "sample",
          "windowId": "sample",
          "kind": "approval",
          "notice": "sample",
          "deadlineMs": 0
        }
      ],
      "operations": [
        {
          "purchaseId": "sample",
          "operationId": "sample",
          "state": "accepted",
          "phase": "deciding",
          "createdAtMs": 0,
          "updatedAtMs": 0,
          "outcome": "sample",
          "totalMinorUnits": 0,
          "currency": "AAA",
          "reason": "sample",
          "challengeStep": "sample",
          "exceeded": {
            "limit": "daily-item-budget",
            "setting": "sample",
            "availableMinorUnits": 0,
            "neededMinorUnits": 0,
            "excessMinorUnits": 0,
            "unset": false
          }
        }
      ],
      "unreadable": [
        {
          "purchaseId": "sample",
          "reason": "sample"
        }
      ],
      "securityCodes": [
        {
          "purchaseId": "sample",
          "windowId": "sample",
          "merchantDomain": "sample",
          "cardLast4": "sample",
          "deadlineMs": 0
        }
      ],
      "stopped": {
        "store": "sample",
        "reason": "sample",
        "path": "sample",
        "message": "sample"
      }
    }
  },
  "payments.purchases.list": {
    "input": {
      "limit": 0,
      "dayKey": "sample"
    },
    "output": {
      "purchases": [
        {
          "purchaseId": "sample",
          "atUtc": "sample",
          "dayKey": "sample",
          "timezone": "sample",
          "merchantDomain": "sample",
          "item": "sample",
          "currency": "sample",
          "itemMinorUnits": 0,
          "taxMinorUnits": 0,
          "feesMinorUnits": 0,
          "shippingMinorUnits": 0,
          "totalMinorUnits": 0,
          "requestedMaximumMinorUnits": 0,
          "shippingTierRequested": "sample",
          "shippingTierUsed": "sample",
          "steppedDown": false,
          "itemPoolDraw": 0,
          "overagePoolDraw": 0,
          "tolerancePoolDraw": 0,
          "cardLast4": "sample",
          "windowKind": "sample",
          "windowOutcome": "sample",
          "answeredBy": "sample",
          "outcome": "sample",
          "refusalReason": "sample",
          "merchantOrderId": "sample",
          "refundedAt": "sample",
          "merchantRecognised": false,
          "merchantQualifier": "sample",
          "merchantDiscovered": false,
          "standingAuthorizationId": "sample"
        }
      ],
      "total": 0,
      "reconciliations": [
        {
          "purchaseId": "sample",
          "operationId": "sample",
          "outcome": "purchased",
          "principalId": "sample",
          "atMs": 0,
          "merchantDomain": "sample",
          "totalMinorUnits": 0,
          "currency": "sample"
        }
      ]
    }
  },
  "payments.standing.create": {
    "input": {
      "confirm": false,
      "item": "sample",
      "merchants": [
        "sample"
      ],
      "maxPerPurchase": "sample",
      "maxPerPeriod": "sample",
      "periodDays": 0,
      "expires": "sample"
    },
    "output": {
      "created": false,
      "authorization": {
        "id": "sample",
        "item": "sample",
        "merchants": [
          "sample"
        ],
        "currency": "sample",
        "maxPerPurchaseMinorUnits": 0,
        "maxPerPeriodMinorUnits": 0,
        "periodDays": 0,
        "spentMinorUnits": 0,
        "leftMinorUnits": 0,
        "createdAt": "sample",
        "expiresAt": "sample",
        "live": false,
        "summary": "sample"
      }
    }
  },
  "payments.standing.delete": {
    "input": {
      "confirm": false,
      "id": "sample"
    },
    "output": {
      "id": "sample",
      "deleted": false
    }
  },
  "payments.standing.list": {
    "input": {},
    "output": {
      "authorizations": [
        {
          "id": "sample",
          "item": "sample",
          "merchants": [
            "sample"
          ],
          "currency": "sample",
          "maxPerPurchaseMinorUnits": 0,
          "maxPerPeriodMinorUnits": 0,
          "periodDays": 0,
          "spentMinorUnits": 0,
          "leftMinorUnits": 0,
          "createdAt": "sample",
          "expiresAt": "sample",
          "live": false,
          "summary": "sample"
        }
      ]
    }
  },
  "permissions.audit.post": {
    "input": {
      "program": "tui",
      "calls": [
        {
          "callId": "sample",
          "tool": "sample",
          "category": "sample",
          "approved": false,
          "sourceLayer": "sample",
          "reasonCode": "sample",
          "riskLevel": "sample",
          "classification": "sample",
          "summary": "sample",
          "reasons": [
            "sample"
          ],
          "target": "sample",
          "host": "sample",
          "requestedAt": 0,
          "decidedAt": 0
        }
      ]
    },
    "output": {
      "recorded": 0,
      "refused": 0
    }
  },
  "permissions.rules.delete": {
    "input": {
      "ruleId": "sample"
    },
    "output": {
      "deleted": false
    }
  },
  "permissions.rules.list": {
    "input": {
      "project": "sample"
    },
    "output": {
      "rules": [
        {
          "id": "sample",
          "effect": "allow",
          "tier": "exact",
          "tool": "sample",
          "description": "sample",
          "createdAt": 0,
          "project": "sample",
          "carried": "sample",
          "madeIn": "sample"
        }
      ]
    }
  },
  "principals.create": {
    "input": {
      "name": "sample",
      "kind": "user",
      "identities": [
        {
          "channel": "sample",
          "value": "sample"
        }
      ],
      "metadata": {}
    },
    "output": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "principals.delete": {
    "input": {
      "principalId": "sample"
    },
    "output": {
      "principalId": "sample",
      "deleted": false
    }
  },
  "principals.get": {
    "input": {
      "principalId": "sample"
    },
    "output": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "principals.list": {
    "input": {},
    "output": {
      "principals": [
        {
          "id": "sample",
          "name": "sample",
          "kind": "user",
          "identities": [
            {
              "channel": "sample",
              "value": "sample"
            }
          ],
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "principals.resolve": {
    "input": {
      "channel": "sample",
      "value": "sample"
    },
    "output": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "known": false
    }
  },
  "principals.update": {
    "input": {
      "principalId": "sample",
      "name": "sample",
      "kind": "user",
      "identities": [
        {
          "channel": "sample",
          "value": "sample"
        }
      ],
      "metadata": {}
    },
    "output": {
      "principal": {
        "id": "sample",
        "name": "sample",
        "kind": "user",
        "identities": [
          {
            "channel": "sample",
            "value": "sample"
          }
        ],
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      }
    }
  },
  "profile.append": {
    "input": {
      "section": "sample",
      "text": "sample",
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.forget": {
    "input": {
      "fieldId": "sample",
      "section": "sample",
      "text": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.get": {
    "input": {
      "fieldId": "sample"
    },
    "output": {
      "fieldId": "sample",
      "present": false,
      "field": {
        "fieldId": "sample",
        "label": "sample",
        "value": "sample",
        "valid": false,
        "section": "sample",
        "invalidReason": "sample",
        "provenance": {
          "surface": "sample",
          "date": "sample",
          "said": "sample",
          "origin": "owner-direct",
          "source": {
            "goal": "sample",
            "criteria": [
              "sample"
            ]
          }
        }
      },
      "disclosure": "sample"
    }
  },
  "profile.person": {
    "input": {
      "name": "sample"
    },
    "output": {
      "name": "sample",
      "lines": [
        {
          "lineIndex": 0,
          "section": "sample",
          "text": "sample",
          "provenance": {
            "surface": "sample",
            "date": "sample",
            "said": "sample",
            "origin": "owner-direct",
            "source": {
              "goal": "sample",
              "criteria": [
                "sample"
              ]
            }
          }
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.provenance": {
    "input": {
      "fieldId": "sample"
    },
    "output": {
      "fieldId": "sample",
      "present": false,
      "handEdited": false,
      "provenance": {
        "surface": "sample",
        "date": "sample",
        "said": "sample",
        "origin": "owner-direct",
        "source": {
          "goal": "sample",
          "criteria": [
            "sample"
          ]
        }
      },
      "superseded": [
        {
          "lineIndex": 0,
          "fieldId": "sample",
          "section": "sample",
          "text": "sample",
          "value": "sample",
          "supersededOn": "sample",
          "previousLine": "sample",
          "provenance": {
            "surface": "sample",
            "date": "sample",
            "said": "sample",
            "origin": "owner-direct",
            "source": {
              "goal": "sample",
              "criteria": [
                "sample"
              ]
            }
          }
        }
      ]
    }
  },
  "profile.read": {
    "input": {},
    "output": {
      "state": {
        "kind": "sample",
        "path": "sample",
        "exists": false,
        "lineCount": 0,
        "fieldCount": 0,
        "proseLineCount": 0,
        "sections": [
          "sample"
        ],
        "invalidFields": [
          {
            "fieldId": "sample",
            "reason": "sample"
          }
        ],
        "reason": "sample"
      },
      "sections": [
        {
          "heading": "sample",
          "tier": "sample",
          "fields": [
            {
              "fieldId": "sample",
              "label": "sample",
              "value": "sample",
              "valid": false,
              "invalidReason": "sample",
              "provenance": {
                "surface": "sample",
                "date": "sample",
                "said": "sample",
                "origin": "owner-direct",
                "source": {
                  "goal": "sample",
                  "criteria": [
                    "sample"
                  ]
                }
              }
            }
          ],
          "prose": [
            {
              "lineIndex": 0,
              "section": "sample",
              "text": "sample",
              "provenance": {
                "surface": "sample",
                "date": "sample",
                "said": "sample",
                "origin": "owner-direct",
                "source": {
                  "goal": "sample",
                  "criteria": [
                    "sample"
                  ]
                }
              }
            }
          ]
        }
      ]
    }
  },
  "profile.set": {
    "input": {
      "fieldId": "sample",
      "value": "sample",
      "surface": "sample",
      "said": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "profile.status": {
    "input": {},
    "output": {
      "kind": "sample",
      "path": "sample",
      "exists": false,
      "lineCount": 0,
      "fieldCount": 0,
      "proseLineCount": 0,
      "sections": [
        "sample"
      ],
      "invalidFields": [
        {
          "fieldId": "sample",
          "reason": "sample"
        }
      ],
      "reason": "sample"
    }
  },
  "profile.undo": {
    "input": {
      "fieldId": "sample",
      "authority": "sample"
    },
    "output": {
      "ok": false,
      "reason": "sample",
      "changes": [
        {
          "kind": "sample",
          "fieldId": "sample",
          "section": "sample",
          "label": "sample",
          "superseded": false
        }
      ],
      "disclosure": "sample"
    }
  },
  "context.windows.learned.post": {
    "input": {
      "program": "tui",
      "model": "sample",
      "tokens": 0,
      "outcome": "refused"
    },
    "output": {
      "kept": false
    }
  },
  "harnesses.auth.cancel": {
    "input": {
      "harness": "claude-code",
      "flowId": "sample",
      "profileId": "sample"
    },
    "output": {
      "cancelled": false
    }
  },
  "harnesses.auth.logout": {
    "input": {
      "harness": "claude-code",
      "profileId": "sample"
    },
    "output": {
      "ok": false,
      "message": "sample"
    }
  },
  "harnesses.auth.start": {
    "input": {
      "harness": "claude-code",
      "methodId": "sample",
      "profileId": "sample",
      "sameMachine": false
    },
    "output": {
      "flowId": "sample",
      "harnessId": "claude-code",
      "profileId": "sample",
      "methodId": "sample",
      "phase": "idle",
      "authorizationUrl": "sample",
      "acceptsCode": false,
      "message": "sample",
      "expiresAt": "sample"
    }
  },
  "harnesses.auth.status": {
    "input": {
      "harness": "claude-code",
      "profileId": "sample"
    },
    "output": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "loggedIn": false,
      "available": false,
      "binaryPath": "sample",
      "account": {
        "email": "sample",
        "subscriptionType": "sample",
        "planLabel": "sample",
        "tokenSource": "sample",
        "apiKeySource": "sample"
      },
      "authMethods": [
        {
          "id": "sample",
          "name": "sample",
          "description": "sample"
        }
      ],
      "activeFlow": {
        "flowId": "sample",
        "harnessId": "claude-code",
        "profileId": "sample",
        "methodId": "sample",
        "phase": "idle",
        "authorizationUrl": "sample",
        "acceptsCode": false,
        "message": "sample",
        "expiresAt": "sample"
      },
      "message": "sample"
    }
  },
  "harnesses.auth.submitCode": {
    "input": {
      "harness": "claude-code",
      "flowId": "sample",
      "code": "sample",
      "profileId": "sample"
    },
    "output": {
      "flowId": "sample",
      "harnessId": "claude-code",
      "profileId": "sample",
      "methodId": "sample",
      "phase": "idle",
      "authorizationUrl": "sample",
      "acceptsCode": false,
      "message": "sample",
      "expiresAt": "sample"
    }
  },
  "harnesses.models": {
    "input": {
      "harness": "claude-code",
      "profileId": "sample",
      "forceRefresh": false
    },
    "output": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "models": [
        {
          "id": "sample",
          "resolvedModel": "sample",
          "name": "sample",
          "description": "sample",
          "isDefault": false,
          "effortLevels": [
            "sample"
          ],
          "defaultEffort": "sample"
        }
      ]
    }
  },
  "harnesses.usage": {
    "input": {
      "harness": "claude-code",
      "profileId": "sample",
      "forceRefresh": false
    },
    "output": {
      "harnessId": "claude-code",
      "profileId": "sample",
      "checkedAt": "sample",
      "windows": [
        {
          "id": "sample",
          "kind": "session",
          "label": "sample",
          "usedPercent": 0,
          "resetsAt": "sample",
          "windowDurationMins": 0
        }
      ],
      "unavailableReason": "unsupported",
      "message": "sample"
    }
  },
  "models.current.get": {
    "input": {},
    "output": {
      "model": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "configured": false,
      "configuredVia": "env",
      "routes": [
        {
          "route": "api-key",
          "label": "sample",
          "configured": false,
          "usable": false,
          "freshness": "healthy",
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "secretKeys": [
            "sample"
          ],
          "serviceNames": [
            "sample"
          ],
          "providerId": "sample",
          "repairHints": [
            "sample"
          ]
        }
      ],
      "effort": "sample"
    }
  },
  "models.current.set": {
    "input": {
      "registryKey": "sample",
      "effort": "sample"
    },
    "output": {
      "model": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "configured": false,
      "configuredVia": "env",
      "routes": [
        {
          "route": "api-key",
          "label": "sample",
          "configured": false,
          "usable": false,
          "freshness": "healthy",
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "secretKeys": [
            "sample"
          ],
          "serviceNames": [
            "sample"
          ],
          "providerId": "sample",
          "repairHints": [
            "sample"
          ]
        }
      ],
      "effort": "sample",
      "persisted": false
    }
  },
  "models.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "configured": false,
          "configuredVia": "env",
          "envVars": [
            "sample"
          ],
          "routes": [
            {
              "route": "api-key",
              "label": "sample",
              "configured": false,
              "usable": false,
              "freshness": "healthy",
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "secretKeys": [
                "sample"
              ],
              "serviceNames": [
                "sample"
              ],
              "providerId": "sample",
              "repairHints": [
                "sample"
              ]
            }
          ],
          "models": [
            {
              "id": "sample",
              "registryKey": "sample",
              "provider": "sample",
              "label": "sample",
              "contextWindow": 0,
              "reasoningOptions": {
                "levels": [
                  "sample"
                ],
                "source": "catalog",
                "effectiveByRequested": {}
              },
              "textWork": "text",
              "priceTier": "free",
              "recommended": "sample"
            }
          ],
          "modelList": {
            "source": "live",
            "listedAt": 0,
            "error": "sample"
          }
        }
      ],
      "currentModel": {
        "registryKey": "sample",
        "provider": "sample",
        "id": "sample"
      },
      "pinned": [
        "sample"
      ],
      "recent": [
        "sample"
      ],
      "secretsResolutionSkipped": false
    }
  },
  "models.refresh": {
    "input": {
      "providerId": "sample"
    },
    "output": {
      "providers": [
        {
          "providerId": "sample",
          "label": "sample",
          "models": 0,
          "source": "live",
          "added": [
            "sample"
          ],
          "removed": [
            "sample"
          ],
          "listedAt": 0,
          "error": "sample",
          "notAsked": false
        }
      ]
    }
  },
  "providers.apiKey.set": {
    "input": {
      "provider": "sample",
      "key": "sample"
    },
    "output": {
      "provider": "sample",
      "keyName": "sample",
      "scope": "sample",
      "signedIn": false
    }
  },
  "providers.get": {
    "input": {
      "providerId": "sample"
    },
    "output": {
      "providerId": "sample",
      "active": false,
      "modelCount": 0,
      "runtime": {
        "auth": {
          "mode": "api-key",
          "configured": false,
          "detail": "sample",
          "envVars": [
            "sample"
          ],
          "routes": [
            {
              "route": "sample",
              "label": "sample",
              "configured": false,
              "usable": false,
              "freshness": "sample",
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "secretKeys": [
                "sample"
              ],
              "serviceNames": [
                "sample"
              ],
              "providerId": "sample",
              "repairHints": [
                "sample"
              ]
            }
          ]
        },
        "models": {
          "defaultModel": "sample",
          "models": [
            "sample"
          ],
          "embeddingModel": "sample",
          "embeddingDimensions": 0,
          "aliases": [
            "sample"
          ],
          "suppressedModelRegistryKeys": [
            "sample"
          ]
        },
        "usage": {
          "streaming": false,
          "toolCalling": false,
          "parallelTools": false,
          "promptCaching": false,
          "cost": {
            "source": "catalog",
            "currency": "sample",
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "detail": "sample"
          },
          "notes": [
            "sample"
          ]
        },
        "policy": {
          "local": false,
          "dataRetention": "sample",
          "streamProtocol": "sample",
          "reasoningMode": "sample",
          "supportedReasoningEfforts": [
            "sample"
          ],
          "cacheStrategy": "sample",
          "notes": [
            "sample"
          ]
        },
        "notes": [
          "sample"
        ]
      },
      "models": [
        {
          "id": "sample",
          "registryKey": "sample",
          "displayName": "sample",
          "selectable": false,
          "contextWindow": 0,
          "family": "Claude",
          "tier": "sample",
          "qualityTier": "S",
          "pricing": {
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "currency": "USD",
            "source": "user",
            "asOf": "sample"
          }
        }
      ]
    }
  },
  "providers.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "providerId": "sample",
          "active": false,
          "modelCount": 0,
          "runtime": {
            "auth": {
              "mode": "api-key",
              "configured": false,
              "detail": "sample",
              "envVars": [
                "sample"
              ],
              "routes": [
                {
                  "route": "sample",
                  "label": "sample",
                  "configured": false,
                  "usable": false,
                  "freshness": "sample",
                  "detail": "sample",
                  "envVars": [
                    "sample"
                  ],
                  "secretKeys": [
                    "sample"
                  ],
                  "serviceNames": [
                    "sample"
                  ],
                  "providerId": "sample",
                  "repairHints": [
                    "sample"
                  ]
                }
              ]
            },
            "models": {
              "defaultModel": "sample",
              "models": [
                "sample"
              ],
              "embeddingModel": "sample",
              "embeddingDimensions": 0,
              "aliases": [
                "sample"
              ],
              "suppressedModelRegistryKeys": [
                "sample"
              ]
            },
            "usage": {
              "streaming": false,
              "toolCalling": false,
              "parallelTools": false,
              "promptCaching": false,
              "cost": {
                "source": "catalog",
                "currency": "sample",
                "inputPerMillionTokens": 0,
                "outputPerMillionTokens": 0,
                "detail": "sample"
              },
              "notes": [
                "sample"
              ]
            },
            "policy": {
              "local": false,
              "dataRetention": "sample",
              "streamProtocol": "sample",
              "reasoningMode": "sample",
              "supportedReasoningEfforts": [
                "sample"
              ],
              "cacheStrategy": "sample",
              "notes": [
                "sample"
              ]
            },
            "notes": [
              "sample"
            ]
          },
          "models": [
            {
              "id": "sample",
              "registryKey": "sample",
              "displayName": "sample",
              "selectable": false,
              "contextWindow": 0,
              "family": "Claude",
              "tier": "sample",
              "qualityTier": "S",
              "pricing": {
                "inputPerMillionTokens": 0,
                "outputPerMillionTokens": 0,
                "currency": "USD",
                "source": "user",
                "asOf": "sample"
              }
            }
          ]
        }
      ]
    }
  },
  "providers.subscription.signIn.begin": {
    "input": {
      "provider": "sample"
    },
    "output": {
      "provider": "sample",
      "authorizationUrl": "sample",
      "finishes": "on-its-own",
      "listenerNote": "sample"
    }
  },
  "providers.subscription.signIn.finish": {
    "input": {
      "provider": "sample",
      "code": "sample"
    },
    "output": {
      "provider": "sample",
      "signedIn": false,
      "tokenType": "sample",
      "expiresAt": 0
    }
  },
  "providers.usage.get": {
    "input": {
      "providerId": "sample"
    },
    "output": {
      "providerId": "sample",
      "active": false,
      "currentModelRegistryKey": "sample",
      "pricingSource": "user",
      "pricingAsOf": "sample",
      "models": [
        {
          "id": "sample",
          "registryKey": "sample",
          "displayName": "sample",
          "selectable": false,
          "contextWindow": 0,
          "family": "Claude",
          "tier": "sample",
          "qualityTier": "S",
          "pricing": {
            "inputPerMillionTokens": 0,
            "outputPerMillionTokens": 0,
            "currency": "USD",
            "source": "user",
            "asOf": "sample"
          }
        }
      ],
      "usage": {
        "streaming": false,
        "toolCalling": false,
        "parallelTools": false,
        "promptCaching": false,
        "cost": {
          "source": "catalog",
          "currency": "sample",
          "inputPerMillionTokens": 0,
          "outputPerMillionTokens": 0,
          "detail": "sample"
        },
        "notes": [
          "sample"
        ]
      }
    }
  },
  "push.subscriptions.create": {
    "input": {
      "endpoint": "sample",
      "keys": {
        "p256dh": "sample",
        "auth": "sample"
      },
      "deviceId": "sample"
    },
    "output": {
      "subscription": {
        "id": "sample",
        "principalId": "sample",
        "deviceId": "sample",
        "endpointOrigin": "sample",
        "createdAt": 0,
        "lastDeliveryAt": 0,
        "lastOutcome": "sample",
        "consecutiveFailures": 0
      }
    }
  },
  "push.subscriptions.delete": {
    "input": {
      "subscriptionId": "sample"
    },
    "output": {
      "subscriptionId": "sample",
      "deleted": false
    }
  },
  "push.subscriptions.list": {
    "input": null,
    "output": {
      "subscriptions": [
        {
          "id": "sample",
          "principalId": "sample",
          "deviceId": "sample",
          "endpointOrigin": "sample",
          "createdAt": 0,
          "lastDeliveryAt": 0,
          "lastOutcome": "sample",
          "consecutiveFailures": 0
        }
      ],
      "lastRemoval": {
        "subscriptionId": "sample",
        "principalId": "sample",
        "endpointOrigin": "sample",
        "reason": "sample",
        "evidence": "sample",
        "removedAt": 0
      }
    }
  },
  "push.subscriptions.reconcile": {
    "input": {
      "deviceId": "sample",
      "endpoint": "sample",
      "keys": {
        "p256dh": "sample",
        "auth": "sample"
      }
    },
    "output": {
      "subscription": {
        "id": "sample",
        "principalId": "sample",
        "deviceId": "sample",
        "endpointOrigin": "sample",
        "createdAt": 0,
        "lastDeliveryAt": 0,
        "lastOutcome": "sample",
        "consecutiveFailures": 0
      },
      "drift": "sample"
    }
  },
  "push.subscriptions.verify": {
    "input": {
      "subscriptionId": "sample"
    },
    "output": {
      "receipt": {
        "subscriptionId": "sample",
        "endpointOrigin": "sample",
        "outcome": "sample",
        "httpStatus": 0,
        "detail": "sample"
      }
    }
  },
  "push.vapid.get": {
    "input": null,
    "output": {
      "publicKey": "sample"
    }
  },
  "quota.fanout.get": {
    "input": {
      "provider": "sample",
      "agentCount": 0,
      "callsPerAgent": 0
    },
    "output": {
      "provider": "sample",
      "verdict": "likely-exhausts",
      "reason": "sample",
      "evidence": {
        "recentRateLimitCount": 0,
        "activeCooldownMs": 0,
        "observedRemaining": 0,
        "observedLimit": 0,
        "requestedAgents": 0
      }
    }
  },
  "quota.snapshot.get": {
    "input": {
      "provider": "sample"
    },
    "output": {
      "provider": "sample",
      "hasSignal": false,
      "observedAt": 0,
      "remaining": 0,
      "limit": 0,
      "resetAt": 0,
      "activeCooldownMs": 0,
      "recentRateLimitCount": 0
    }
  },
  "stepup.challenge.mint": {
    "input": {
      "rendezvousId": "sample",
      "sessionId": "sample",
      "method": "sample",
      "path": "sample",
      "ttlMs": 0
    },
    "output": {
      "challengeId": "sample",
      "challenge": "sample",
      "expiresAt": 0
    }
  },
  "stepup.credentials.list": {
    "input": {},
    "output": {
      "credentials": [
        {
          "credentialId": "sample",
          "label": "sample",
          "createdAt": 0,
          "signCount": 0
        }
      ]
    }
  },
  "stepup.credentials.register": {
    "input": {
      "rpId": "sample",
      "origin": "sample",
      "credentialId": "sample",
      "publicKeyCose": "sample",
      "signCount": 0,
      "userVerification": "required",
      "label": "sample"
    },
    "output": {
      "credential": {
        "credentialId": "sample",
        "label": "sample",
        "createdAt": 0,
        "signCount": 0
      }
    }
  },
  "stepup.credentials.remove": {
    "input": {
      "credentialId": "sample"
    },
    "output": {
      "credentialId": "sample",
      "removed": false
    }
  },
  "remote.backends.list": {
    "input": {},
    "output": {
      "backends": [
        {
          "peerId": "sample",
          "displayName": "sample",
          "backendKind": "docker",
          "backendConfig": {
            "kind": "docker",
            "containerName": "sample",
            "dockerHost": "sample",
            "sshHost": "sample",
            "sshPort": 0,
            "sshUser": "sample",
            "identityRef": "sample",
            "provider": "gcp",
            "credentialRef": "sample",
            "projectId": "sample",
            "location": "sample",
            "instance": "sample",
            "cwd": "sample",
            "allowedCommands": [
              "sample"
            ]
          }
        }
      ],
      "unreadable": [
        {
          "peerId": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "remote.backends.register": {
    "input": {
      "peerId": "sample",
      "displayName": "sample",
      "backendKind": "docker",
      "backendConfig": {
        "containerName": "sample",
        "dockerHost": "sample",
        "sshHost": "sample",
        "sshPort": 0,
        "sshUser": "sample",
        "identityRef": "sample",
        "provider": "gcp",
        "credentialRef": "sample",
        "projectId": "sample",
        "location": "sample",
        "instance": "sample",
        "cwd": "sample",
        "allowedCommands": [
          "sample"
        ]
      }
    },
    "output": {
      "backend": {
        "peerId": "sample",
        "displayName": "sample",
        "backendKind": "docker",
        "backendConfig": {
          "kind": "docker",
          "containerName": "sample",
          "dockerHost": "sample",
          "sshHost": "sample",
          "sshPort": 0,
          "sshUser": "sample",
          "identityRef": "sample",
          "provider": "gcp",
          "credentialRef": "sample",
          "projectId": "sample",
          "location": "sample",
          "instance": "sample",
          "cwd": "sample",
          "allowedCommands": [
            "sample"
          ]
        }
      }
    }
  },
  "remote.backends.remove": {
    "input": {
      "peerId": "sample"
    },
    "output": {
      "peerId": "sample",
      "removed": false
    }
  },
  "remote.node_host.contract": {
    "input": {},
    "output": {
      "contract": {
        "schemaVersion": 0,
        "transport": "sample",
        "basePath": "sample",
        "peerKinds": [
          "node"
        ],
        "workTypes": [
          "invoke"
        ],
        "scopes": [
          "sample"
        ],
        "recommendedHeartbeatMs": 0,
        "recommendedWorkPullMs": 0,
        "endpoints": [
          {
            "id": "sample",
            "method": "GET",
            "path": "sample",
            "auth": "none",
            "description": "sample",
            "requiredScope": "sample",
            "inputSchema": {},
            "outputSchema": {}
          }
        ],
        "workCompletionStatuses": [
          "queued"
        ],
        "metadata": {}
      }
    }
  },
  "remote.pair.requests.approve": {
    "input": {
      "requestId": "sample",
      "note": "sample",
      "label": "sample",
      "metadata": {},
      "confirmReplace": false
    },
    "output": {
      "request": {
        "id": "sample",
        "peerKind": "node",
        "requestedId": "sample",
        "label": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "requestedBy": "remote",
        "status": "pending",
        "challengePreview": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "approvedAt": 0,
        "verifiedAt": 0,
        "rejectedAt": 0,
        "expiresAt": 0,
        "peerId": "sample",
        "remoteAddress": "sample",
        "metadata": {}
      },
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.pair.requests.list": {
    "input": {},
    "output": {
      "requests": [
        {
          "id": "sample",
          "peerKind": "node",
          "requestedId": "sample",
          "label": "sample",
          "platform": "sample",
          "deviceFamily": "sample",
          "version": "sample",
          "clientMode": "sample",
          "capabilities": [
            "sample"
          ],
          "commands": [
            "sample"
          ],
          "requestedBy": "remote",
          "status": "pending",
          "challengePreview": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "approvedAt": 0,
          "verifiedAt": 0,
          "rejectedAt": 0,
          "expiresAt": 0,
          "peerId": "sample",
          "remoteAddress": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "remote.pair.requests.reject": {
    "input": {
      "requestId": "sample",
      "note": "sample",
      "label": "sample",
      "metadata": {},
      "confirmReplace": false
    },
    "output": {
      "request": {
        "id": "sample",
        "peerKind": "node",
        "requestedId": "sample",
        "label": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "requestedBy": "remote",
        "status": "pending",
        "challengePreview": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "approvedAt": 0,
        "verifiedAt": 0,
        "rejectedAt": 0,
        "expiresAt": 0,
        "peerId": "sample",
        "remoteAddress": "sample",
        "metadata": {}
      }
    }
  },
  "remote.peers.disconnect": {
    "input": {
      "peerId": "sample",
      "note": "sample",
      "requeueClaimedWork": false
    },
    "output": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.get": {
    "input": {
      "peerId": "sample"
    },
    "output": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.invoke": {
    "input": {
      "peerId": "sample",
      "command": "sample",
      "payload": "sample",
      "priority": "default",
      "waitMs": 0,
      "timeoutMs": 0,
      "sessionId": "sample",
      "routeId": "sample",
      "automationRunId": "sample",
      "automationJobId": "sample",
      "approvalId": "sample",
      "metadata": {}
    },
    "output": {
      "work": {
        "id": "sample",
        "peerId": "sample",
        "peerKind": "node",
        "type": "invoke",
        "command": "sample",
        "priority": "default",
        "status": "queued",
        "payload": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "queuedBy": "sample",
        "claimedAt": 0,
        "claimTokenId": "sample",
        "leaseExpiresAt": 0,
        "completedAt": 0,
        "timeoutMs": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "automationRunId": "sample",
        "automationJobId": "sample",
        "approvalId": "sample",
        "result": "sample",
        "error": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "metadata": {}
      },
      "backend": {
        "peerId": "sample",
        "backendKind": "docker",
        "exitCode": 0,
        "completed": false,
        "stdout": "sample",
        "stderr": "sample",
        "stdoutBytes": 0,
        "stdoutTruncated": false,
        "stderrTruncated": false
      },
      "completed": false
    }
  },
  "remote.peers.list": {
    "input": {
      "kind": "node",
      "limit": 0
    },
    "output": {
      "peers": [
        {
          "id": "sample",
          "kind": "node",
          "label": "sample",
          "requestedId": "sample",
          "platform": "sample",
          "deviceFamily": "sample",
          "version": "sample",
          "clientMode": "sample",
          "capabilities": [
            "sample"
          ],
          "commands": [
            "sample"
          ],
          "permissions": {},
          "status": "paired",
          "pairedAt": 0,
          "verifiedAt": 0,
          "lastSeenAt": 0,
          "lastConnectedAt": 0,
          "lastDisconnectedAt": 0,
          "lastRemoteAddress": "sample",
          "activeTokenId": "sample",
          "tokens": [
            {
              "id": "sample",
              "label": "sample",
              "scopes": [
                "sample"
              ],
              "issuedAt": 0,
              "lastUsedAt": 0,
              "rotatedAt": 0,
              "revokedAt": 0,
              "fingerprint": "sample"
            }
          ],
          "metadata": {}
        }
      ]
    }
  },
  "remote.peers.token.revoke": {
    "input": {
      "peerId": "sample",
      "tokenId": "sample",
      "note": "sample"
    },
    "output": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      }
    }
  },
  "remote.peers.token.rotate": {
    "input": {
      "peerId": "sample",
      "label": "sample",
      "scopes": [
        "sample"
      ]
    },
    "output": {
      "peer": {
        "id": "sample",
        "kind": "node",
        "label": "sample",
        "requestedId": "sample",
        "platform": "sample",
        "deviceFamily": "sample",
        "version": "sample",
        "clientMode": "sample",
        "capabilities": [
          "sample"
        ],
        "commands": [
          "sample"
        ],
        "permissions": {},
        "status": "paired",
        "pairedAt": 0,
        "verifiedAt": 0,
        "lastSeenAt": 0,
        "lastConnectedAt": 0,
        "lastDisconnectedAt": 0,
        "lastRemoteAddress": "sample",
        "activeTokenId": "sample",
        "tokens": [
          {
            "id": "sample",
            "label": "sample",
            "scopes": [
              "sample"
            ],
            "issuedAt": 0,
            "lastUsedAt": 0,
            "rotatedAt": 0,
            "revokedAt": 0,
            "fingerprint": "sample"
          }
        ],
        "metadata": {}
      },
      "token": {
        "id": "sample",
        "label": "sample",
        "scopes": [
          "sample"
        ],
        "issuedAt": 0,
        "lastUsedAt": 0,
        "rotatedAt": 0,
        "revokedAt": 0,
        "fingerprint": "sample",
        "value": "sample"
      }
    }
  },
  "remote.snapshot": {
    "input": {},
    "output": {
      "daemon": {
        "transportState": "sample",
        "isRunning": false,
        "runningJobCount": 0,
        "lastError": "sample"
      },
      "acp": {
        "transportState": "sample",
        "activeConnectionIds": [
          "sample"
        ],
        "totalSpawned": 0,
        "totalFailed": 0,
        "lastError": "sample"
      },
      "registry": {
        "pools": 0,
        "contracts": 0,
        "artifacts": 0,
        "poolEntries": [
          {
            "id": "sample",
            "label": "sample",
            "trustClass": "sample",
            "preferredTemplate": "sample",
            "maxRunners": 0,
            "runnerIds": [
              "sample"
            ]
          }
        ],
        "contractEntries": [
          {
            "id": "sample",
            "runnerId": "sample",
            "label": "sample",
            "template": "sample",
            "poolId": "sample",
            "taskId": "sample",
            "sourceTransport": "sample",
            "trustClass": "sample",
            "executionProtocol": "sample",
            "reviewMode": "sample",
            "communicationLane": "sample",
            "transportState": "sample",
            "lastError": "sample"
          }
        ],
        "artifactEntries": [
          {
            "id": "sample",
            "runnerId": "sample",
            "createdAt": 0,
            "status": "sample",
            "summary": "sample",
            "error": "sample"
          }
        ]
      },
      "supervisor": {
        "sessions": 0,
        "degraded": 0,
        "capturedAt": 0,
        "entries": [
          {
            "runnerId": "sample",
            "label": "sample",
            "transportState": "sample",
            "heartbeat": "sample",
            "taskId": "sample"
          }
        ]
      },
      "distributed": {
        "pairRequests": [
          {
            "id": "sample",
            "peerKind": "node",
            "requestedId": "sample",
            "label": "sample",
            "platform": "sample",
            "deviceFamily": "sample",
            "version": "sample",
            "clientMode": "sample",
            "capabilities": [
              "sample"
            ],
            "commands": [
              "sample"
            ],
            "requestedBy": "remote",
            "status": "pending",
            "challengePreview": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "approvedAt": 0,
            "verifiedAt": 0,
            "rejectedAt": 0,
            "expiresAt": 0,
            "peerId": "sample",
            "remoteAddress": "sample",
            "metadata": {}
          }
        ],
        "peers": [
          {
            "id": "sample",
            "kind": "node",
            "label": "sample",
            "requestedId": "sample",
            "platform": "sample",
            "deviceFamily": "sample",
            "version": "sample",
            "clientMode": "sample",
            "capabilities": [
              "sample"
            ],
            "commands": [
              "sample"
            ],
            "permissions": {},
            "status": "paired",
            "pairedAt": 0,
            "verifiedAt": 0,
            "lastSeenAt": 0,
            "lastConnectedAt": 0,
            "lastDisconnectedAt": 0,
            "lastRemoteAddress": "sample",
            "activeTokenId": "sample",
            "tokens": [
              {
                "id": "sample",
                "label": "sample",
                "scopes": [
                  "sample"
                ],
                "issuedAt": 0,
                "lastUsedAt": 0,
                "rotatedAt": 0,
                "revokedAt": 0,
                "fingerprint": "sample"
              }
            ],
            "metadata": {}
          }
        ],
        "work": [
          {
            "id": "sample",
            "peerId": "sample",
            "peerKind": "node",
            "type": "invoke",
            "command": "sample",
            "priority": "default",
            "status": "queued",
            "payload": "sample",
            "createdAt": 0,
            "updatedAt": 0,
            "queuedBy": "sample",
            "claimedAt": 0,
            "claimTokenId": "sample",
            "leaseExpiresAt": 0,
            "completedAt": 0,
            "timeoutMs": 0,
            "sessionId": "sample",
            "routeId": "sample",
            "automationRunId": "sample",
            "automationJobId": "sample",
            "approvalId": "sample",
            "result": "sample",
            "error": "sample",
            "telemetry": {
              "usage": {
                "inputTokens": 0,
                "outputTokens": 0,
                "cacheReadTokens": 0,
                "cacheWriteTokens": 0,
                "reasoningTokens": 0
              },
              "llmCallCount": 0,
              "toolCallCount": 0,
              "turnCount": 0,
              "modelId": "sample",
              "providerId": "sample",
              "reasoningSummaryPresent": false,
              "source": "local-agent"
            },
            "metadata": {}
          }
        ],
        "audit": [
          {
            "id": "sample",
            "action": "pair-requested",
            "actor": "sample",
            "peerId": "sample",
            "requestId": "sample",
            "workId": "sample",
            "createdAt": 0,
            "note": "sample",
            "metadata": {}
          }
        ]
      }
    }
  },
  "remote.work.cancel": {
    "input": {
      "workId": "sample",
      "reason": "sample"
    },
    "output": {
      "work": {
        "id": "sample",
        "peerId": "sample",
        "peerKind": "node",
        "type": "invoke",
        "command": "sample",
        "priority": "default",
        "status": "queued",
        "payload": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "queuedBy": "sample",
        "claimedAt": 0,
        "claimTokenId": "sample",
        "leaseExpiresAt": 0,
        "completedAt": 0,
        "timeoutMs": 0,
        "sessionId": "sample",
        "routeId": "sample",
        "automationRunId": "sample",
        "automationJobId": "sample",
        "approvalId": "sample",
        "result": "sample",
        "error": "sample",
        "telemetry": {
          "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
            "reasoningTokens": 0
          },
          "llmCallCount": 0,
          "toolCallCount": 0,
          "turnCount": 0,
          "modelId": "sample",
          "providerId": "sample",
          "reasoningSummaryPresent": false,
          "source": "local-agent"
        },
        "metadata": {}
      }
    }
  },
  "remote.work.list": {
    "input": {},
    "output": {
      "work": [
        {
          "id": "sample",
          "peerId": "sample",
          "peerKind": "node",
          "type": "invoke",
          "command": "sample",
          "priority": "default",
          "status": "queued",
          "payload": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "queuedBy": "sample",
          "claimedAt": 0,
          "claimTokenId": "sample",
          "leaseExpiresAt": 0,
          "completedAt": 0,
          "timeoutMs": 0,
          "sessionId": "sample",
          "routeId": "sample",
          "automationRunId": "sample",
          "automationJobId": "sample",
          "approvalId": "sample",
          "result": "sample",
          "error": "sample",
          "telemetry": {
            "usage": {
              "inputTokens": 0,
              "outputTokens": 0,
              "cacheReadTokens": 0,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0
            },
            "llmCallCount": 0,
            "toolCallCount": 0,
            "turnCount": 0,
            "modelId": "sample",
            "providerId": "sample",
            "reasoningSummaryPresent": false,
            "source": "local-agent"
          },
          "metadata": {}
        }
      ]
    }
  },
  "secureAddress.get": {
    "input": {},
    "output": {
      "notice": "sample",
      "intro": "sample",
      "choices": [
        {
          "id": "lets-encrypt",
          "title": "sample",
          "does": "sample",
          "needs": "sample",
          "phoneGains": "sample",
          "sends": "sample",
          "caution": "sample"
        }
      ],
      "groupLines": [
        "sample"
      ],
      "node": false,
      "inForce": {
        "on": false,
        "certificate": "local-authority",
        "servedToNetwork": false,
        "serving": false,
        "port": 0,
        "address": "sample",
        "names": [
          "sample"
        ],
        "notAfter": 0,
        "problem": "sample",
        "from": "this-machine",
        "servedSource": "local-authority",
        "reach": "sample"
      },
      "letsEncrypt": {
        "domain": "sample",
        "tokenStored": false,
        "tokenUnreadable": "sample",
        "issuing": false,
        "certificate": {
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "issuedAt": 0
        },
        "lastAttempt": {
          "at": 0,
          "ok": false,
          "words": "sample"
        },
        "addressProblem": "sample",
        "routerCheck": {
          "name": "sample",
          "ok": false,
          "words": "sample"
        },
        "addressRecords": {}
      },
      "ownFiles": {
        "certFile": "sample",
        "keyFile": "sample",
        "check": {
          "ok": false,
          "problem": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0
        }
      },
      "localAuthority": {
        "made": false,
        "fingerprint": "sample",
        "page": "sample"
      },
      "tailscale": {
        "address": "sample"
      },
      "group": {
        "following": {
          "nodeId": "sample",
          "name": "sample"
        },
        "received": {
          "leadName": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "receivedAt": 0,
          "source": "local-authority"
        },
        "followers": [
          {
            "name": "sample",
            "address": "sample",
            "port": 0,
            "covered": false,
            "needs": "sample"
          }
        ],
        "formerHolders": [
          {
            "name": "sample",
            "at": 0,
            "until": 0,
            "source": "local-authority"
          }
        ]
      },
      "reissue": {
        "title": "sample",
        "line": "sample",
        "available": false
      },
      "replaceAuthority": {
        "title": "sample",
        "line": "sample",
        "question": "sample",
        "available": false
      },
      "serve": {
        "title": "sample",
        "line": "sample",
        "available": false
      }
    }
  },
  "secureAddress.reissue": {
    "input": {},
    "output": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.replaceAuthority": {
    "input": {},
    "output": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.serve": {
    "input": {},
    "output": {
      "ok": false,
      "words": "sample",
      "status": {
        "notice": "sample",
        "intro": "sample",
        "choices": [
          {
            "id": "lets-encrypt",
            "title": "sample",
            "does": "sample",
            "needs": "sample",
            "phoneGains": "sample",
            "sends": "sample",
            "caution": "sample"
          }
        ],
        "groupLines": [
          "sample"
        ],
        "node": false,
        "inForce": {
          "on": false,
          "certificate": "local-authority",
          "servedToNetwork": false,
          "serving": false,
          "port": 0,
          "address": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "problem": "sample",
          "from": "this-machine",
          "servedSource": "local-authority",
          "reach": "sample"
        },
        "letsEncrypt": {
          "domain": "sample",
          "tokenStored": false,
          "tokenUnreadable": "sample",
          "issuing": false,
          "certificate": {
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "issuedAt": 0
          },
          "lastAttempt": {
            "at": 0,
            "ok": false,
            "words": "sample"
          },
          "addressProblem": "sample",
          "routerCheck": {
            "name": "sample",
            "ok": false,
            "words": "sample"
          },
          "addressRecords": {}
        },
        "ownFiles": {
          "certFile": "sample",
          "keyFile": "sample",
          "check": {
            "ok": false,
            "problem": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0
          }
        },
        "localAuthority": {
          "made": false,
          "fingerprint": "sample",
          "page": "sample"
        },
        "tailscale": {
          "address": "sample"
        },
        "group": {
          "following": {
            "nodeId": "sample",
            "name": "sample"
          },
          "received": {
            "leadName": "sample",
            "names": [
              "sample"
            ],
            "notAfter": 0,
            "receivedAt": 0,
            "source": "local-authority"
          },
          "followers": [
            {
              "name": "sample",
              "address": "sample",
              "port": 0,
              "covered": false,
              "needs": "sample"
            }
          ],
          "formerHolders": [
            {
              "name": "sample",
              "at": 0,
              "until": 0,
              "source": "local-authority"
            }
          ]
        },
        "reissue": {
          "title": "sample",
          "line": "sample",
          "available": false
        },
        "replaceAuthority": {
          "title": "sample",
          "line": "sample",
          "question": "sample",
          "available": false
        },
        "serve": {
          "title": "sample",
          "line": "sample",
          "available": false
        }
      }
    }
  },
  "secureAddress.set": {
    "input": {
      "certificate": "lets-encrypt",
      "domain": "sample",
      "cloudflareToken": "sample",
      "certFile": "sample",
      "keyFile": "sample"
    },
    "output": {
      "notice": "sample",
      "intro": "sample",
      "choices": [
        {
          "id": "lets-encrypt",
          "title": "sample",
          "does": "sample",
          "needs": "sample",
          "phoneGains": "sample",
          "sends": "sample",
          "caution": "sample"
        }
      ],
      "groupLines": [
        "sample"
      ],
      "node": false,
      "inForce": {
        "on": false,
        "certificate": "local-authority",
        "servedToNetwork": false,
        "serving": false,
        "port": 0,
        "address": "sample",
        "names": [
          "sample"
        ],
        "notAfter": 0,
        "problem": "sample",
        "from": "this-machine",
        "servedSource": "local-authority",
        "reach": "sample"
      },
      "letsEncrypt": {
        "domain": "sample",
        "tokenStored": false,
        "tokenUnreadable": "sample",
        "issuing": false,
        "certificate": {
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "issuedAt": 0
        },
        "lastAttempt": {
          "at": 0,
          "ok": false,
          "words": "sample"
        },
        "addressProblem": "sample",
        "routerCheck": {
          "name": "sample",
          "ok": false,
          "words": "sample"
        },
        "addressRecords": {}
      },
      "ownFiles": {
        "certFile": "sample",
        "keyFile": "sample",
        "check": {
          "ok": false,
          "problem": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0
        }
      },
      "localAuthority": {
        "made": false,
        "fingerprint": "sample",
        "page": "sample"
      },
      "tailscale": {
        "address": "sample"
      },
      "group": {
        "following": {
          "nodeId": "sample",
          "name": "sample"
        },
        "received": {
          "leadName": "sample",
          "names": [
            "sample"
          ],
          "notAfter": 0,
          "receivedAt": 0,
          "source": "local-authority"
        },
        "followers": [
          {
            "name": "sample",
            "address": "sample",
            "port": 0,
            "covered": false,
            "needs": "sample"
          }
        ],
        "formerHolders": [
          {
            "name": "sample",
            "at": 0,
            "until": 0,
            "source": "local-authority"
          }
        ]
      },
      "reissue": {
        "title": "sample",
        "line": "sample",
        "available": false
      },
      "replaceAuthority": {
        "title": "sample",
        "line": "sample",
        "question": "sample",
        "available": false
      },
      "serve": {
        "title": "sample",
        "line": "sample",
        "available": false
      }
    }
  },
  "tailscale.get": {
    "input": {},
    "output": {
      "available": false,
      "loggedIn": false,
      "magicDnsName": "sample",
      "httpsUrl": "sample",
      "detail": "sample",
      "lastServe": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "activeServe": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      }
    }
  },
  "tailscale.serve.run": {
    "input": {},
    "output": {
      "receipt": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "publicBaseUrlUpdated": false,
      "receiptRecorded": false,
      "answers": {
        "ok": false,
        "detail": "sample"
      }
    }
  },
  "tailscale.serve.stop": {
    "input": {},
    "output": {
      "receipt": {
        "at": 0,
        "action": "serve",
        "command": "sample",
        "ok": false,
        "url": "sample",
        "port": 0,
        "previousPublicBaseUrl": "sample",
        "enableUrl": "sample",
        "detail": "sample"
      },
      "publicBaseUrlRestored": false,
      "publicBaseUrlDetail": "sample",
      "receiptRecorded": false
    }
  },
  "review.snapshot": {
    "input": {},
    "output": {
      "apiFamilies": [
        "sample"
      ],
      "routes": [
        "sample"
      ],
      "sessions": 0,
      "tasks": 0,
      "pendingApprovals": 0,
      "remoteContracts": 0,
      "panels": 0
    }
  },
  "rewind.apply": {
    "input": {
      "sessionId": "sample",
      "turnId": "sample",
      "scope": "files",
      "confirmToken": "sample"
    },
    "output": {
      "receipt": {
        "sessionId": "sample",
        "turnId": "sample",
        "scope": "files",
        "appliedAt": 0,
        "files": {
          "restored": false,
          "checkpointId": "sample",
          "safetyCheckpointId": "sample",
          "restoredFileCount": 0,
          "removedFileCount": 0
        },
        "conversation": {
          "rewound": false,
          "droppedMessages": 0,
          "undoSnapshotId": "sample"
        },
        "undo": {
          "files": {
            "restoreCheckpointId": "sample"
          },
          "conversation": {
            "undoSnapshotId": "sample",
            "expiresAfter": "sample"
          }
        },
        "warnings": [
          "sample"
        ]
      },
      "refused": false,
      "refusal": {
        "reason": "sample",
        "confirmField": "sample",
        "planMethod": "sample",
        "options": [
          "sample"
        ]
      }
    }
  },
  "rewind.conversation.host.register": {
    "input": {
      "sessionId": "sample",
      "hostId": "sample",
      "label": "sample",
      "leaseMs": 0
    },
    "output": {
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      },
      "renewed": false,
      "maxWaitMs": 0,
      "answerTimeoutMs": 0
    }
  },
  "rewind.conversation.host.release": {
    "input": {
      "sessionId": "sample",
      "hostId": "sample"
    },
    "output": {
      "released": false,
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      }
    }
  },
  "rewind.conversation.hosts.list": {
    "input": {},
    "output": {
      "hosts": [
        {
          "hostId": "sample",
          "sessionId": "sample",
          "label": "sample",
          "registeredAt": 0,
          "leaseExpiresAt": 0
        }
      ]
    }
  },
  "rewind.conversation.requests.answer": {
    "input": {
      "hostId": "sample",
      "requestId": "sample",
      "messagesToDrop": 0,
      "messagesRemaining": 0,
      "revision": "sample",
      "droppedMessages": 0,
      "undoSnapshotId": "sample",
      "undoExpiresAfter": "sample",
      "undone": false,
      "notSaved": "sample",
      "unavailableReason": "sample",
      "unavailableCode": "UNDO_POINT_GONE"
    },
    "output": {
      "accepted": false,
      "request": {
        "requestId": "sample",
        "sessionId": "sample",
        "turnId": "sample",
        "kind": "preview",
        "undoSnapshotId": "sample",
        "expectedRevision": "sample",
        "expiresAt": 0
      }
    }
  },
  "rewind.conversation.requests.take": {
    "input": {
      "hostId": "sample",
      "waitMs": 0,
      "limit": 0
    },
    "output": {
      "requests": [
        {
          "requestId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "kind": "preview",
          "undoSnapshotId": "sample",
          "expectedRevision": "sample",
          "expiresAt": 0
        }
      ],
      "host": {
        "hostId": "sample",
        "sessionId": "sample",
        "label": "sample",
        "registeredAt": 0,
        "leaseExpiresAt": 0
      }
    }
  },
  "rewind.plan": {
    "input": {
      "sessionId": "sample",
      "turnId": "sample",
      "scope": "files"
    },
    "output": {
      "sessionId": "sample",
      "turnId": "sample",
      "scope": "files",
      "token": "sample",
      "expiresAt": 0,
      "files": {
        "available": false,
        "checkpointId": "sample",
        "checkpointLabel": "sample",
        "affectedFileCount": 0
      },
      "conversation": {
        "available": false,
        "messagesToDrop": 0,
        "messagesRemaining": 0
      },
      "warnings": [
        "sample"
      ]
    }
  },
  "rewind.undo": {
    "input": {
      "sessionId": "sample",
      "undoSnapshotId": "sample"
    },
    "output": {
      "undone": false,
      "sessionId": "sample",
      "undoSnapshotId": "sample",
      "refusal": {
        "code": "sample",
        "state": "sample",
        "reason": "sample",
        "next": [
          "sample"
        ]
      },
      "notSaved": "sample"
    }
  },
  "routes.bindings.create": {
    "input": {
      "id": "sample",
      "kind": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "externalId": "sample",
      "sessionPolicy": "sample",
      "threadPolicy": "sample",
      "deliveryGuarantee": "sample",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "metadata": {}
    },
    "output": {
      "id": "sample",
      "kind": "session",
      "surfaceKind": "tui",
      "surfaceId": "sample",
      "externalId": "sample",
      "sessionPolicy": "create-or-bind",
      "threadPolicy": "preserve",
      "deliveryGuarantee": "best-effort",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "lastSeenAt": 0,
      "createdAt": 0,
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "routes.bindings.delete": {
    "input": {
      "bindingId": "sample"
    },
    "output": {
      "removed": false,
      "id": "sample"
    }
  },
  "routes.bindings.list": {
    "input": {},
    "output": {
      "bindings": [
        {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "routes.bindings.update": {
    "input": {
      "bindingId": "sample",
      "sessionPolicy": "sample",
      "threadPolicy": "sample",
      "deliveryGuarantee": "sample",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "metadata": {}
    },
    "output": {
      "id": "sample",
      "kind": "session",
      "surfaceKind": "tui",
      "surfaceId": "sample",
      "externalId": "sample",
      "sessionPolicy": "create-or-bind",
      "threadPolicy": "preserve",
      "deliveryGuarantee": "best-effort",
      "threadId": "sample",
      "channelId": "sample",
      "sessionId": "sample",
      "jobId": "sample",
      "runId": "sample",
      "title": "sample",
      "lastSeenAt": 0,
      "createdAt": 0,
      "updatedAt": 0,
      "metadata": {}
    }
  },
  "routes.snapshot": {
    "input": {},
    "output": {
      "totalBindings": 0,
      "activeBindings": 0,
      "recentBindings": 0,
      "bindings": [
        {
          "id": "sample",
          "kind": "session",
          "surfaceKind": "tui",
          "surfaceId": "sample",
          "externalId": "sample",
          "sessionPolicy": "create-or-bind",
          "threadPolicy": "preserve",
          "deliveryGuarantee": "best-effort",
          "threadId": "sample",
          "channelId": "sample",
          "sessionId": "sample",
          "jobId": "sample",
          "runId": "sample",
          "title": "sample",
          "lastSeenAt": 0,
          "createdAt": 0,
          "updatedAt": 0,
          "metadata": {}
        }
      ]
    }
  },
  "surfaces.list": {
    "input": {},
    "output": {
      "surfaces": [
        {
          "id": "sample",
          "kind": "sample",
          "label": "sample",
          "enabled": false,
          "state": "sample",
          "configuredAt": 0,
          "lastSeenAt": 0,
          "defaultRouteId": "sample",
          "accountId": "sample",
          "capabilities": [
            "sample"
          ],
          "metadata": {}
        }
      ]
    }
  },
  "devices.artifacts.delete": {
    "input": {
      "artifactId": "sample"
    },
    "output": {
      "deleted": false,
      "removal": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "fileName": "sample",
        "reason": "sample",
        "removedAt": 0,
        "byteLength": 0
      },
      "detail": "sample"
    }
  },
  "devices.artifacts.list": {
    "input": {
      "nodeId": "sample",
      "limit": 0
    },
    "output": {
      "artifacts": [
        {
          "artifactId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "kind": "sample",
          "mediaType": "sample",
          "byteLength": 0,
          "capturedAt": 0,
          "expiresAt": 0,
          "reason": "sample",
          "daemonPath": "sample"
        }
      ],
      "retained": 0,
      "retentionHours": 0
    }
  },
  "devices.artifacts.read": {
    "input": {
      "artifactId": "sample"
    },
    "output": {
      "artifact": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "kind": "sample",
        "mediaType": "sample",
        "byteLength": 0,
        "capturedAt": 0,
        "expiresAt": 0,
        "reason": "sample",
        "daemonPath": "sample"
      },
      "dataBase64": "sample"
    }
  },
  "devices.capability.request": {
    "input": {
      "nodeId": "sample",
      "capabilityId": "sample",
      "reason": "sample",
      "input": {},
      "sessionId": "sample",
      "timeoutMs": 0
    },
    "output": {
      "ok": false,
      "nodeId": "sample",
      "capabilityId": "sample",
      "capabilityTitle": "sample",
      "authority": "sample",
      "grantId": "sample",
      "data": "sample",
      "artifact": {
        "artifactId": "sample",
        "nodeId": "sample",
        "capabilityId": "sample",
        "kind": "sample",
        "mediaType": "sample",
        "byteLength": 0,
        "capturedAt": 0,
        "expiresAt": 0,
        "reason": "sample",
        "daemonPath": "sample"
      },
      "refusal": "sample",
      "detail": "sample"
    }
  },
  "devices.grants.list": {
    "input": {
      "nodeId": "sample",
      "limit": 0
    },
    "output": {
      "grants": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "nodeKind": "sample",
          "capabilityId": "sample",
          "capabilityTitle": "sample",
          "scope": "sample",
          "grantedAt": 0,
          "expiresAt": 0,
          "lastUsedAt": 0,
          "useCount": 0,
          "grantedBy": "sample"
        }
      ],
      "audit": [
        {
          "id": "sample",
          "action": "sample",
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "at": 0,
          "actor": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "devices.grants.revoke": {
    "input": {
      "grantId": "sample"
    },
    "output": {
      "revoked": 0,
      "removals": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "scope": "sample",
          "reason": "sample",
          "removedAt": 0
        }
      ]
    }
  },
  "devices.housekeeping.run": {
    "input": {},
    "output": {
      "summary": "sample",
      "sweptAt": 0,
      "grantsRemoved": [
        {
          "grantId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "scope": "sample",
          "reason": "sample",
          "removedAt": 0
        }
      ],
      "grantsRetained": 0,
      "capturesRemoved": [
        {
          "artifactId": "sample",
          "nodeId": "sample",
          "capabilityId": "sample",
          "fileName": "sample",
          "reason": "sample",
          "removedAt": 0,
          "byteLength": 0
        }
      ],
      "capturesRetained": 0,
      "bytesReclaimed": 0
    }
  },
  "devices.nodes.list": {
    "input": {},
    "output": {
      "nodes": [
        {
          "nodeId": "sample",
          "nodeKind": "sample",
          "nodeKindLabel": "sample",
          "label": "sample",
          "platform": "sample",
          "appVersion": "sample",
          "contractVersion": 0,
          "contractCompatible": false,
          "supported": [
            "sample"
          ],
          "undeclared": [
            "sample"
          ],
          "gatedBySecureContext": [
            "sample"
          ],
          "unknownDeclared": [
            "sample"
          ]
        }
      ],
      "capabilities": [
        {
          "id": "sample",
          "family": "sample",
          "title": "sample",
          "purpose": "sample",
          "effect": "sample",
          "sensitivity": "sample",
          "producesArtifact": false,
          "allowAlwaysOffered": false
        }
      ],
      "mode": "sample",
      "allowAlwaysOffer": "sample",
      "captureRetentionHours": 0
    }
  },
  "runtime.metrics.get": {
    "input": {},
    "output": {
      "counters": {},
      "gauges": {},
      "histograms": {},
      "toolFormat": {
        "byModel": {},
        "byClass": {}
      }
    }
  },
  "scheduler.capacity": {
    "input": {},
    "output": {
      "slotsTotal": 0,
      "slotsInUse": 0,
      "queueDepth": 0,
      "oldestQueuedAgeMs": 0
    }
  },
  "services.install": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.restart": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.start": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.status": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.stop": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "services.uninstall": {
    "input": {},
    "output": {
      "platform": "sample",
      "serviceName": "sample",
      "path": "sample",
      "installed": false,
      "autostart": false,
      "running": false,
      "pid": 0,
      "logPath": "sample",
      "commandPreview": "sample",
      "contents": "sample",
      "suggestedCommands": [
        "sample"
      ],
      "lastAction": "sample",
      "actionError": "sample",
      "network": {
        "controlPlane": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "httpListener": {
          "surface": "controlPlane",
          "host": "sample",
          "port": 0,
          "mode": "off",
          "scheme": "http",
          "trustProxy": false,
          "certFile": "sample",
          "keyFile": "sample",
          "usingDefaultPaths": false,
          "ready": false,
          "errors": [
            "sample"
          ],
          "keyPermissions": {
            "available": false,
            "safe": false,
            "mode": "sample"
          }
        },
        "outbound": {
          "mode": "bundled",
          "allowInsecureLocalhost": false,
          "customCaFile": "sample",
          "customCaDir": "sample",
          "customCaEntryCount": 0,
          "effectiveCaStrategy": "bun-default",
          "errors": [
            "sample"
          ]
        }
      }
    }
  },
  "sessions.changes.get": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "checkpointCount": 0,
      "checkpointIds": [
        "sample"
      ],
      "from": "sample",
      "baseUnavailable": false,
      "attributionApproximate": false,
      "to": "sample",
      "files": [
        "sample"
      ],
      "nativeRevision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "unifiedDiff": "sample",
      "stat": "sample"
    }
  },
  "sessions.checkpoints.changed": {
    "input": {
      "sessionId": "sample",
      "change": "created",
      "checkpointId": "sample"
    },
    "output": {
      "announced": false
    }
  },
  "sessions.close": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.contextUsage.get": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "estimatedContextTokens": 0,
      "contextWindow": 0,
      "contextUsagePct": 0,
      "contextRemainingTokens": 0,
      "contextWindowSource": "provider_api",
      "contextWindowOrigin": {
        "kind": "user_override"
      },
      "contextWindowAcceptedFloor": 0,
      "estimated": false
    }
  },
  "sessions.create": {
    "input": {
      "title": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "workingDirectory": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.delete": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "deleted": false
    }
  },
  "sessions.detach": {
    "input": {
      "sessionId": "sample",
      "surfaceId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.followUp": {
    "input": {
      "sessionId": "sample",
      "body": "sample",
      "messageId": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "routing": {
        "providerId": "sample",
        "modelId": "sample",
        "providerSelection": "inherit-current",
        "providerFailurePolicy": "ordered-fallbacks",
        "fallbackModels": [
          "sample"
        ],
        "helperModel": {
          "providerId": "sample",
          "modelId": "sample"
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "tools": [
          "sample"
        ],
        "reasoningEffort": "none"
      }
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "message": {
        "id": "sample",
        "sessionId": "sample",
        "role": "user",
        "body": "sample",
        "createdAt": 0,
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "routeId": "sample",
        "agentId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "metadata": {}
      },
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      },
      "mode": "spawn",
      "agentId": "sample"
    }
  },
  "sessions.get": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "body": "sample",
          "createdAt": 0,
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "routeId": "sample",
          "agentId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "metadata": {}
        }
      ],
      "total": 0,
      "offset": 0,
      "nextOffset": 0,
      "hasMore": false
    }
  },
  "sessions.hosted.attach": {
    "input": {
      "sessionId": "sample",
      "clientId": "sample",
      "leaseMs": 0
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "history": [
        {
          "role": "user",
          "content": "sample",
          "at": 0,
          "toolCalls": [
            {
              "id": "sample",
              "name": "sample",
              "arguments": {}
            }
          ],
          "callId": "sample",
          "correlationId": "sample"
        }
      ],
      "historyAsOf": 0
    }
  },
  "sessions.hosted.create": {
    "input": {
      "workspaceRoot": "sample",
      "title": "sample",
      "modelId": "sample",
      "initialPrompt": "sample",
      "detachPolicy": "kill",
      "clientId": "sample",
      "originSurface": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.detach": {
    "input": {
      "sessionId": "sample",
      "clientId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.history": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "history": [
        {
          "role": "user",
          "content": "sample",
          "at": 0,
          "toolCalls": [
            {
              "id": "sample",
              "name": "sample",
              "arguments": {}
            }
          ],
          "callId": "sample",
          "correlationId": "sample"
        }
      ]
    }
  },
  "sessions.hosted.kill": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      }
    }
  },
  "sessions.hosted.list": {
    "input": {
      "includeTerminated": false
    },
    "output": {
      "sessions": [
        {
          "id": "sample",
          "nativeConversation": true,
          "workspaceRoot": "sample",
          "title": "sample",
          "status": "idle",
          "detachPolicy": "kill",
          "effectiveDetachPolicy": "kill",
          "attachedClients": [
            "sample"
          ],
          "providerId": "sample",
          "modelId": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "turnCount": 0,
          "messageCount": 0,
          "lastTurnAt": 0,
          "terminatedAt": 0,
          "terminatedReason": "sample",
          "restoredFromDisk": false,
          "originSurface": "sample",
          "clientOrigin": {
            "host": "sample",
            "program": "sample",
            "pid": 0,
            "startedAt": 0,
            "processIdentity": "sample",
            "device": "sample",
            "principal": "sample",
            "sessionId": "sample",
            "projectRoot": "sample",
            "detached": false,
            "alive": false
          },
          "owners": [
            "sample"
          ],
          "permissionMode": "ask-me",
          "harness": "native",
          "contractIds": [
            "sample"
          ],
          "saveError": "sample"
        }
      ]
    }
  },
  "sessions.hosted.share": {
    "input": {
      "sessionId": "sample",
      "principalId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "owners": [
        "sample"
      ],
      "added": false
    }
  },
  "sessions.hosted.unshare": {
    "input": {
      "sessionId": "sample",
      "principalId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "nativeConversation": true,
        "workspaceRoot": "sample",
        "title": "sample",
        "status": "idle",
        "detachPolicy": "kill",
        "effectiveDetachPolicy": "kill",
        "attachedClients": [
          "sample"
        ],
        "providerId": "sample",
        "modelId": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "turnCount": 0,
        "messageCount": 0,
        "lastTurnAt": 0,
        "terminatedAt": 0,
        "terminatedReason": "sample",
        "restoredFromDisk": false,
        "originSurface": "sample",
        "clientOrigin": {
          "host": "sample",
          "program": "sample",
          "pid": 0,
          "startedAt": 0,
          "processIdentity": "sample",
          "device": "sample",
          "principal": "sample",
          "sessionId": "sample",
          "projectRoot": "sample",
          "detached": false,
          "alive": false
        },
        "owners": [
          "sample"
        ],
        "permissionMode": "ask-me",
        "harness": "native",
        "contractIds": [
          "sample"
        ],
        "saveError": "sample"
      },
      "owners": [
        "sample"
      ],
      "removed": false
    }
  },
  "sessions.hosted.workspaces": {
    "input": {},
    "output": {
      "roots": [
        "sample"
      ]
    }
  },
  "sessions.inputs.cancel": {
    "input": {
      "sessionId": "sample",
      "inputId": "sample"
    },
    "output": {
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      }
    }
  },
  "sessions.inputs.deliver": {
    "input": {
      "sessionId": "sample",
      "inputId": "sample",
      "consumed": false,
      "agentId": "sample",
      "surfaceInstance": "sample",
      "answer": "sample",
      "status": "sample",
      "claim": false,
      "claimEpoch": 0
    },
    "output": {
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      }
    }
  },
  "sessions.inputs.list": {
    "input": {
      "sessionId": "sample",
      "limit": 0,
      "state": "sample",
      "since": 0
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "inputs": [
        {
          "id": "sample",
          "sessionId": "sample",
          "intent": "submit",
          "state": "queued",
          "correlationId": "sample",
          "causationId": "sample",
          "body": "sample",
          "createdAt": 0,
          "updatedAt": 0,
          "routeId": "sample",
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "externalId": "sample",
          "threadId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "activeAgentId": "sample",
          "metadata": {},
          "routing": {
            "providerId": "sample",
            "modelId": "sample",
            "providerSelection": "inherit-current",
            "providerFailurePolicy": "ordered-fallbacks",
            "fallbackModels": [
              "sample"
            ],
            "helperModel": {
              "providerId": "sample",
              "modelId": "sample"
            },
            "executionIntent": {
              "riskClass": "safe",
              "requiresApproval": false,
              "networkPolicy": "inherit",
              "filesystemPolicy": "inherit"
            },
            "tools": [
              "sample"
            ],
            "reasoningEffort": "none"
          },
          "error": "sample"
        }
      ],
      "more": false,
      "next": "sample"
    }
  },
  "sessions.integration.snapshot": {
    "input": {},
    "output": {
      "id": "sample",
      "title": "sample",
      "status": "sample",
      "recoveryState": "sample",
      "projectRoot": "sample",
      "isResumed": false,
      "resumedFromId": "sample",
      "compactionState": "sample",
      "lastCompactedAt": 0,
      "lineage": [
        "sample"
      ]
    }
  },
  "sessions.list": {
    "input": {},
    "output": {
      "totals": {
        "sessions": 0,
        "active": 0,
        "closed": 0
      },
      "sessions": [
        {
          "id": "sample",
          "kind": "sample",
          "project": "sample",
          "title": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "lastMessageAt": 0,
          "closedAt": 0,
          "lastActivityAt": 0,
          "messageCount": 0,
          "retainedMessageCount": 0,
          "channelPermissionMode": "ask-me",
          "channelPermissionModeRevision": 0,
          "pendingInputCount": 0,
          "routeIds": [
            "sample"
          ],
          "surfaceKinds": [
            "sample"
          ],
          "participants": [
            {
              "surfaceKind": "sample",
              "surfaceId": "sample",
              "externalId": "sample",
              "userId": "sample",
              "displayName": "sample",
              "routeId": "sample",
              "lastSeenAt": 0
            }
          ],
          "activeAgentId": "sample",
          "lastAgentId": "sample",
          "lastAgentModel": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ],
      "unreadable": [
        {
          "kind": "session",
          "id": "sample",
          "reason": "sample"
        }
      ]
    }
  },
  "sessions.messages.create": {
    "input": {
      "sessionId": "sample",
      "body": "sample",
      "messageId": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "kind": "sample",
      "routing": {
        "providerId": "sample",
        "modelId": "sample",
        "providerSelection": "inherit-current",
        "providerFailurePolicy": "ordered-fallbacks",
        "fallbackModels": [
          "sample"
        ],
        "helperModel": {
          "providerId": "sample",
          "modelId": "sample"
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "tools": [
          "sample"
        ],
        "reasoningEffort": "none"
      }
    },
    "output": {
      "messageId": "sample",
      "sessionId": "sample",
      "inputId": "sample",
      "mode": "spawn"
    }
  },
  "sessions.messages.list": {
    "input": {
      "sessionId": "sample",
      "limit": 0,
      "offset": 0,
      "before": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "messages": [
        {
          "id": "sample",
          "sessionId": "sample",
          "role": "user",
          "body": "sample",
          "createdAt": 0,
          "surfaceKind": "sample",
          "surfaceId": "sample",
          "routeId": "sample",
          "agentId": "sample",
          "userId": "sample",
          "displayName": "sample",
          "metadata": {}
        }
      ],
      "total": 0,
      "offset": 0,
      "nextOffset": 0,
      "hasMore": false
    }
  },
  "sessions.permissionMode.get": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "mode": "ask-me",
      "chosenMode": "ask-me",
      "reason": "sample",
      "words": {
        "chosen": "sample",
        "inForce": "sample",
        "chosenWhen": "sample",
        "chosenShort": "sample",
        "because": "sample",
        "failure": false,
        "sentence": "sample",
        "asksBefore": "sample"
      }
    }
  },
  "sessions.permissionMode.set": {
    "input": {
      "sessionId": "sample",
      "mode": "ask-me"
    },
    "output": {
      "sessionId": "sample",
      "mode": "ask-me",
      "previousMode": "ask-me"
    }
  },
  "sessions.queuedMessages.delete": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "id": "sample",
      "deleted": false
    }
  },
  "sessions.queuedMessages.edit": {
    "input": {
      "sessionId": "sample",
      "messageId": "sample",
      "text": "sample"
    },
    "output": {
      "sessionId": "sample",
      "id": "sample",
      "text": "sample"
    }
  },
  "sessions.queuedMessages.list": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "messages": [
        {
          "id": "sample",
          "queuedAt": 0,
          "text": "sample"
        }
      ]
    }
  },
  "sessions.register": {
    "input": {
      "sessionId": "sample",
      "kind": "tui",
      "project": "sample",
      "title": "sample",
      "participant": {
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "routeId": "sample",
        "lastSeenAt": 0
      },
      "reopen": false
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "reopened": false,
      "conflict": {
        "status": "closed"
      }
    }
  },
  "sessions.reopen": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      }
    }
  },
  "sessions.search": {
    "input": {
      "query": "sample",
      "project": "sample",
      "kind": "sample",
      "surfaceKind": "sample",
      "status": "active",
      "includeClosed": false,
      "limit": 0,
      "cursor": "sample"
    },
    "output": {
      "sessions": [
        {
          "id": "sample",
          "kind": "sample",
          "project": "sample",
          "title": "sample",
          "status": "active",
          "createdAt": 0,
          "updatedAt": 0,
          "lastMessageAt": 0,
          "closedAt": 0,
          "lastActivityAt": 0,
          "messageCount": 0,
          "retainedMessageCount": 0,
          "channelPermissionMode": "ask-me",
          "channelPermissionModeRevision": 0,
          "pendingInputCount": 0,
          "routeIds": [
            "sample"
          ],
          "surfaceKinds": [
            "sample"
          ],
          "participants": [
            {
              "surfaceKind": "sample",
              "surfaceId": "sample",
              "externalId": "sample",
              "userId": "sample",
              "displayName": "sample",
              "routeId": "sample",
              "lastSeenAt": 0
            }
          ],
          "activeAgentId": "sample",
          "lastAgentId": "sample",
          "lastAgentModel": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ],
      "nextCursor": "sample",
      "hasMore": false
    }
  },
  "sessions.steer": {
    "input": {
      "sessionId": "sample",
      "body": "sample",
      "messageId": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "routing": {
        "providerId": "sample",
        "modelId": "sample",
        "providerSelection": "inherit-current",
        "providerFailurePolicy": "ordered-fallbacks",
        "fallbackModels": [
          "sample"
        ],
        "helperModel": {
          "providerId": "sample",
          "modelId": "sample"
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "tools": [
          "sample"
        ],
        "reasoningEffort": "none"
      },
      "allowSpawnFallback": false
    },
    "output": {
      "session": {
        "id": "sample",
        "kind": "sample",
        "project": "sample",
        "title": "sample",
        "status": "active",
        "createdAt": 0,
        "updatedAt": 0,
        "lastMessageAt": 0,
        "closedAt": 0,
        "lastActivityAt": 0,
        "messageCount": 0,
        "retainedMessageCount": 0,
        "channelPermissionMode": "ask-me",
        "channelPermissionModeRevision": 0,
        "pendingInputCount": 0,
        "routeIds": [
          "sample"
        ],
        "surfaceKinds": [
          "sample"
        ],
        "participants": [
          {
            "surfaceKind": "sample",
            "surfaceId": "sample",
            "externalId": "sample",
            "userId": "sample",
            "displayName": "sample",
            "routeId": "sample",
            "lastSeenAt": 0
          }
        ],
        "activeAgentId": "sample",
        "lastAgentId": "sample",
        "lastAgentModel": "sample",
        "lastError": "sample",
        "metadata": {}
      },
      "message": {
        "id": "sample",
        "sessionId": "sample",
        "role": "user",
        "body": "sample",
        "createdAt": 0,
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "routeId": "sample",
        "agentId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "metadata": {}
      },
      "input": {
        "id": "sample",
        "sessionId": "sample",
        "intent": "submit",
        "state": "queued",
        "correlationId": "sample",
        "causationId": "sample",
        "body": "sample",
        "createdAt": 0,
        "updatedAt": 0,
        "routeId": "sample",
        "surfaceKind": "sample",
        "surfaceId": "sample",
        "externalId": "sample",
        "threadId": "sample",
        "userId": "sample",
        "displayName": "sample",
        "activeAgentId": "sample",
        "metadata": {},
        "routing": {
          "providerId": "sample",
          "modelId": "sample",
          "providerSelection": "inherit-current",
          "providerFailurePolicy": "ordered-fallbacks",
          "fallbackModels": [
            "sample"
          ],
          "helperModel": {
            "providerId": "sample",
            "modelId": "sample"
          },
          "executionIntent": {
            "riskClass": "safe",
            "requiresApproval": false,
            "networkPolicy": "inherit",
            "filesystemPolicy": "inherit"
          },
          "tools": [
            "sample"
          ],
          "reasoningEffort": "none"
        },
        "error": "sample"
      },
      "mode": "spawn",
      "agentId": "sample"
    }
  },
  "sessions.toolCalls.cancel": {
    "input": {
      "sessionId": "sample",
      "callId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "callId": "sample",
      "cancelled": false
    }
  },
  "sessions.turns.cancel": {
    "input": {
      "sessionId": "sample",
      "expectedTurnId": "sample"
    },
    "output": {
      "sessionId": "sample",
      "expectedTurnId": "sample",
      "status": "cancellation-requested",
      "activeTurnId": "sample"
    }
  },
  "security.settings": {
    "input": {},
    "output": {
      "settings": [
        {
          "key": "sample",
          "type": "setting",
          "defaultState": "sample",
          "currentState": "sample",
          "value": "sample",
          "defaultValue": "sample",
          "insecure": false,
          "securityRelevant": false,
          "summary": "sample",
          "insecureWhen": "sample",
          "enablementEffect": "sample",
          "enablementRequirements": [
            "sample"
          ],
          "operationalNotes": [
            "sample"
          ]
        }
      ]
    }
  },
  "settings.snapshot": {
    "input": {},
    "output": {
      "available": false,
      "reason": "sample"
    }
  },
  "skills.create": {
    "input": {
      "name": "sample",
      "description": "sample",
      "body": "sample",
      "metadata": {}
    },
    "output": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "skills.delete": {
    "input": {
      "name": "sample"
    },
    "output": {
      "name": "sample",
      "deleted": false,
      "path": "sample"
    }
  },
  "skills.get": {
    "input": {
      "name": "sample"
    },
    "output": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "skills.list": {
    "input": {},
    "output": {
      "skills": [
        {
          "name": "sample",
          "description": "sample",
          "metadata": {},
          "updatedAt": 0,
          "origin": "project-local",
          "path": "sample"
        }
      ]
    }
  },
  "skills.update": {
    "input": {
      "name": "sample",
      "description": "sample",
      "body": "sample",
      "metadata": {}
    },
    "output": {
      "skill": {
        "name": "sample",
        "description": "sample",
        "metadata": {},
        "updatedAt": 0,
        "origin": "project-local",
        "path": "sample",
        "body": "sample"
      }
    }
  },
  "tasks.cancel": {
    "input": {
      "taskId": "sample"
    },
    "output": {
      "retried": false,
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      },
      "agentId": "sample"
    }
  },
  "tasks.create": {
    "input": {
      "task": "sample",
      "model": "sample",
      "tools": [
        "sample"
      ],
      "provider": "sample",
      "routing": {
        "providerId": "sample",
        "modelId": "sample",
        "providerSelection": "inherit-current",
        "providerFailurePolicy": "ordered-fallbacks",
        "fallbackModels": [
          "sample"
        ],
        "helperModel": {
          "providerId": "sample",
          "modelId": "sample"
        },
        "executionIntent": {
          "riskClass": "safe",
          "requiresApproval": false,
          "networkPolicy": "inherit",
          "filesystemPolicy": "inherit"
        },
        "tools": [
          "sample"
        ],
        "reasoningEffort": "none"
      },
      "sessionId": "sample",
      "routeId": "sample",
      "surfaceKind": "sample",
      "surfaceId": "sample",
      "externalId": "sample",
      "threadId": "sample",
      "userId": "sample",
      "displayName": "sample",
      "title": "sample",
      "metadata": {},
      "workingDirectory": "sample"
    },
    "output": {
      "acknowledged": false,
      "mode": "sample",
      "sessionId": "sample",
      "agentId": "sample",
      "status": "sample",
      "task": "sample",
      "model": "sample",
      "tools": [
        "sample"
      ]
    }
  },
  "tasks.get": {
    "input": {
      "taskId": "sample"
    },
    "output": {
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      }
    }
  },
  "tasks.list": {
    "input": {
      "limit": 0
    },
    "output": {
      "queued": 0,
      "running": 0,
      "blocked": 0,
      "totals": {
        "created": 0,
        "completed": 0,
        "failed": 0,
        "cancelled": 0
      },
      "tasks": [
        {
          "id": "sample",
          "kind": "exec",
          "title": "sample",
          "description": "sample",
          "status": "queued",
          "owner": "sample",
          "cancellable": false,
          "parentTaskId": "sample",
          "childTaskIds": [
            "sample"
          ],
          "queuedAt": 0,
          "startedAt": 0,
          "endedAt": 0,
          "exitCode": 0,
          "error": "sample",
          "result": "sample",
          "correlationId": "sample",
          "turnId": "sample"
        }
      ],
      "withheld": "sample"
    }
  },
  "tasks.retry": {
    "input": {
      "taskId": "sample"
    },
    "output": {
      "retried": false,
      "task": {
        "id": "sample",
        "kind": "exec",
        "title": "sample",
        "description": "sample",
        "status": "queued",
        "owner": "sample",
        "cancellable": false,
        "parentTaskId": "sample",
        "childTaskIds": [
          "sample"
        ],
        "queuedAt": 0,
        "startedAt": 0,
        "endedAt": 0,
        "exitCode": 0,
        "error": "sample",
        "result": "sample",
        "correlationId": "sample",
        "turnId": "sample"
      },
      "agentId": "sample"
    }
  },
  "tasks.status": {
    "input": {
      "agentId": "sample"
    },
    "output": {
      "agentId": "sample",
      "task": "sample",
      "status": "sample",
      "model": "sample",
      "tools": [
        "sample"
      ],
      "durationMs": 0,
      "toolCallCount": 0,
      "progress": "sample",
      "error": "sample"
    }
  },
  "telemetry.errors.list": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "id": "sample",
          "domain": "sample",
          "type": "sample",
          "timestamp": 0,
          "severity": "debug",
          "traceId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "taskId": "sample",
          "source": "sample",
          "message": "sample",
          "payload": "sample",
          "attributes": {},
          "error": {
            "name": "sample",
            "message": "sample",
            "summary": "sample",
            "hint": "sample",
            "code": "sample",
            "category": "authentication",
            "source": "provider",
            "recoverable": false,
            "statusCode": 0,
            "provider": "sample",
            "operation": "sample",
            "phase": "sample",
            "requestId": "sample",
            "providerCode": "sample",
            "providerType": "sample",
            "retryAfterMs": 0
          }
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "telemetry.events.list": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "id": "sample",
          "domain": "sample",
          "type": "sample",
          "timestamp": 0,
          "severity": "debug",
          "traceId": "sample",
          "sessionId": "sample",
          "turnId": "sample",
          "agentId": "sample",
          "taskId": "sample",
          "source": "sample",
          "message": "sample",
          "payload": "sample",
          "attributes": {},
          "error": {
            "name": "sample",
            "message": "sample",
            "summary": "sample",
            "hint": "sample",
            "code": "sample",
            "category": "authentication",
            "source": "provider",
            "recoverable": false,
            "statusCode": 0,
            "provider": "sample",
            "operation": "sample",
            "phase": "sample",
            "requestId": "sample",
            "providerCode": "sample",
            "providerType": "sample",
            "retryAfterMs": 0
          }
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "telemetry.metrics.get": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "generatedAt": 0,
      "runtime": {
        "sessionId": "sample",
        "conversationSessionId": "sample",
        "sessionStatus": "sample",
        "traceExport": {
          "recording": false,
          "endpoints": [
            "sample"
          ],
          "unreachable": [
            "sample"
          ]
        },
        "tasks": {
          "total": 0,
          "queued": 0,
          "running": 0,
          "blocked": 0
        },
        "agents": {
          "total": 0,
          "active": 0
        },
        "approvals": {
          "pending": 0
        }
      },
      "sessionMetrics": {
        "turns": 0,
        "toolCalls": 0,
        "toolErrors": 0,
        "agentsSpawned": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "permissionPrompts": 0,
        "permissionDenials": 0,
        "errors": 0,
        "warnings": 0
      },
      "aggregates": {
        "totalEvents": 0,
        "totalErrors": 0,
        "totalWarnings": 0,
        "totalSpans": 0,
        "byDomain": {},
        "byEventType": {},
        "errorsByCategory": {}
      }
    }
  },
  "telemetry.otlp.logs": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "resourceLogs": [
        {}
      ]
    }
  },
  "telemetry.otlp.metrics": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "resourceMetrics": [
        {}
      ]
    }
  },
  "telemetry.otlp.traces": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "resourceSpans": [
        {}
      ]
    }
  },
  "telemetry.snapshot": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "generatedAt": 0,
      "service": {
        "name": "sample",
        "version": "sample"
      },
      "capabilities": {
        "signals": {
          "events": false,
          "errors": false,
          "metrics": false,
          "traces": false
        },
        "encodings": {
          "json": false,
          "sse": false,
          "otlpJson": {
            "traces": false,
            "metrics": false,
            "logs": false
          }
        }
      },
      "runtime": {
        "sessionId": "sample",
        "conversationSessionId": "sample",
        "sessionStatus": "sample",
        "traceExport": {
          "recording": false,
          "endpoints": [
            "sample"
          ],
          "unreachable": [
            "sample"
          ]
        },
        "tasks": {
          "total": 0,
          "queued": 0,
          "running": 0,
          "blocked": 0
        },
        "agents": {
          "total": 0,
          "active": 0
        },
        "approvals": {
          "pending": 0
        }
      },
      "sessionMetrics": {
        "turns": 0,
        "toolCalls": 0,
        "toolErrors": 0,
        "agentsSpawned": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "permissionPrompts": 0,
        "permissionDenials": 0,
        "errors": 0,
        "warnings": 0
      },
      "aggregates": {
        "totalEvents": 0,
        "totalErrors": 0,
        "totalWarnings": 0,
        "totalSpans": 0,
        "byDomain": {},
        "byEventType": {},
        "errorsByCategory": {}
      },
      "recent": {
        "events": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "id": "sample",
              "domain": "sample",
              "type": "sample",
              "timestamp": 0,
              "severity": "debug",
              "traceId": "sample",
              "sessionId": "sample",
              "turnId": "sample",
              "agentId": "sample",
              "taskId": "sample",
              "source": "sample",
              "message": "sample",
              "payload": "sample",
              "attributes": {},
              "error": {
                "name": "sample",
                "message": "sample",
                "summary": "sample",
                "hint": "sample",
                "code": "sample",
                "category": "authentication",
                "source": "provider",
                "recoverable": false,
                "statusCode": 0,
                "provider": "sample",
                "operation": "sample",
                "phase": "sample",
                "requestId": "sample",
                "providerCode": "sample",
                "providerType": "sample",
                "retryAfterMs": 0
              }
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        },
        "errors": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "id": "sample",
              "domain": "sample",
              "type": "sample",
              "timestamp": 0,
              "severity": "debug",
              "traceId": "sample",
              "sessionId": "sample",
              "turnId": "sample",
              "agentId": "sample",
              "taskId": "sample",
              "source": "sample",
              "message": "sample",
              "payload": "sample",
              "attributes": {},
              "error": {
                "name": "sample",
                "message": "sample",
                "summary": "sample",
                "hint": "sample",
                "code": "sample",
                "category": "authentication",
                "source": "provider",
                "recoverable": false,
                "statusCode": 0,
                "provider": "sample",
                "operation": "sample",
                "phase": "sample",
                "requestId": "sample",
                "providerCode": "sample",
                "providerType": "sample",
                "retryAfterMs": 0
              }
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        },
        "spans": {
          "version": 0,
          "view": "safe",
          "rawAccessible": false,
          "items": [
            {
              "name": "sample",
              "kind": 0,
              "spanContext": {
                "traceId": "sample",
                "spanId": "sample",
                "isValid": false
              },
              "parentSpanId": "sample",
              "startTimeMs": 0,
              "endTimeMs": 0,
              "durationMs": 0,
              "attributes": {},
              "events": [
                {
                  "name": "sample",
                  "timestamp": 0,
                  "attributes": {}
                }
              ],
              "status": {
                "code": 0,
                "message": "sample"
              },
              "instrumentationScope": "sample"
            }
          ],
          "pageInfo": {
            "limit": 0,
            "returned": 0,
            "hasMore": false,
            "cursor": "sample",
            "nextCursor": "sample"
          }
        }
      }
    }
  },
  "telemetry.stream": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "capabilities": {
        "signals": {
          "events": false,
          "errors": false,
          "metrics": false,
          "traces": false
        },
        "encodings": {
          "json": false,
          "sse": false,
          "otlpJson": {
            "traces": false,
            "metrics": false,
            "logs": false
          }
        }
      },
      "view": "safe",
      "rawAccessible": false,
      "resumedFrom": "sample",
      "gap": false,
      "truncated": false
    }
  },
  "telemetry.traces.list": {
    "input": {
      "limit": 0,
      "since": 0,
      "until": 0,
      "domains": "sample",
      "types": "sample",
      "severity": "debug",
      "traceId": "sample",
      "sessionId": "sample",
      "turnId": "sample",
      "agentId": "sample",
      "taskId": "sample",
      "cursor": "sample",
      "view": "safe"
    },
    "output": {
      "version": 0,
      "view": "safe",
      "rawAccessible": false,
      "items": [
        {
          "name": "sample",
          "kind": 0,
          "spanContext": {
            "traceId": "sample",
            "spanId": "sample",
            "isValid": false
          },
          "parentSpanId": "sample",
          "startTimeMs": 0,
          "endTimeMs": 0,
          "durationMs": 0,
          "attributes": {},
          "events": [
            {
              "name": "sample",
              "timestamp": 0,
              "attributes": {}
            }
          ],
          "status": {
            "code": 0,
            "message": "sample"
          },
          "instrumentationScope": "sample"
        }
      ],
      "pageInfo": {
        "limit": 0,
        "returned": 0,
        "hasMore": false,
        "cursor": "sample",
        "nextCursor": "sample"
      }
    }
  },
  "voice.providers.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ]
        }
      ]
    }
  },
  "voice.realtime.session": {
    "input": {
      "providerId": "sample",
      "modelId": "sample",
      "voiceId": "sample",
      "inputFormat": "sample",
      "outputFormat": "sample",
      "instructions": "sample",
      "metadata": {}
    },
    "output": {
      "providerId": "sample",
      "sessionId": "sample",
      "transport": "sample",
      "url": "sample",
      "expiresAt": 0,
      "headers": {},
      "metadata": {}
    }
  },
  "voice.status": {
    "input": {},
    "output": {
      "enabled": false,
      "providerCount": 0,
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "state": "sample",
          "capabilities": [
            "sample"
          ],
          "configured": false,
          "detail": "sample",
          "metadata": {}
        }
      ],
      "note": "sample"
    }
  },
  "voice.stt": {
    "input": {
      "providerId": "sample",
      "audio": {
        "mimeType": "sample",
        "format": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "sampleRateHz": 0,
        "durationMs": 0,
        "metadata": {}
      },
      "language": "sample",
      "modelId": "sample",
      "prompt": "sample",
      "metadata": {}
    },
    "output": {
      "providerId": "sample",
      "text": "sample",
      "language": "sample",
      "segments": [
        {
          "text": "sample",
          "startMs": 0,
          "endMs": 0,
          "confidence": 0
        }
      ],
      "metadata": {}
    }
  },
  "voice.tts": {
    "input": {
      "providerId": "sample",
      "text": "sample",
      "voiceId": "sample",
      "modelId": "sample",
      "format": "sample",
      "speed": 0,
      "metadata": {}
    },
    "output": {
      "providerId": "sample",
      "audio": {
        "mimeType": "sample",
        "format": "sample",
        "dataBase64": "sample",
        "uri": "sample",
        "sampleRateHz": 0,
        "durationMs": 0,
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "voice.tts.stream": {
    "input": {
      "providerId": "sample",
      "text": "sample",
      "voiceId": "sample",
      "modelId": "sample",
      "format": "sample",
      "speed": 0,
      "metadata": {}
    },
    "output": {
      "contentType": "sample",
      "providerId": "sample",
      "format": "sample"
    }
  },
  "voice.voices.list": {
    "input": {
      "providerId": "sample"
    },
    "output": {
      "voices": [
        {
          "id": "sample",
          "label": "sample",
          "locale": "sample",
          "gender": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "watchers.create": {
    "input": {
      "id": "sample",
      "label": "sample",
      "kind": "sample",
      "sourceId": "sample",
      "sourceKind": "sample",
      "intervalMs": 0,
      "metadata": {},
      "url": "sample",
      "method": "sample",
      "path": "sample",
      "endpoint": "sample",
      "address": "sample",
      "headers": {}
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.delete": {
    "input": {
      "watcherId": "sample"
    },
    "output": {
      "removed": false,
      "id": "sample"
    }
  },
  "watchers.list": {
    "input": {},
    "output": {
      "watchers": [
        {
          "id": "sample",
          "kind": "sample",
          "label": "sample",
          "state": "sample",
          "source": {
            "id": "sample",
            "kind": "sample",
            "label": "sample",
            "enabled": false,
            "createdAt": 0,
            "updatedAt": 0,
            "metadata": {}
          },
          "intervalMs": 0,
          "lastHeartbeatAt": 0,
          "sourceLagMs": 0,
          "sourceStatus": "sample",
          "degradedReason": "sample",
          "lastCheckpoint": "sample",
          "lastError": "sample",
          "metadata": {}
        }
      ]
    }
  },
  "watchers.run": {
    "input": {
      "watcherId": "sample"
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.start": {
    "input": {
      "watcherId": "sample"
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.stop": {
    "input": {
      "watcherId": "sample"
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "watchers.triggers.cancel": {
    "input": {
      "id": "sample"
    },
    "output": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.create": {
    "input": {
      "definition": {},
      "workingDirectory": "sample"
    },
    "output": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.grant.list": {
    "input": {},
    "output": {
      "grants": [
        {
          "id": "sample",
          "description": "sample",
          "command": "sample",
          "args": [
            "sample"
          ],
          "cwd": "sample",
          "digest": "sample",
          "confirmedBy": "sample",
          "confirmedAt": "sample"
        }
      ]
    }
  },
  "watchers.triggers.grant.register": {
    "input": {
      "id": "sample",
      "description": "sample",
      "command": "sample",
      "args": [
        "sample"
      ],
      "cwd": "sample"
    },
    "output": {
      "grant": {
        "id": "sample",
        "description": "sample",
        "command": "sample",
        "args": [
          "sample"
        ],
        "cwd": "sample",
        "digest": "sample",
        "confirmedBy": "sample",
        "confirmedAt": "sample"
      }
    }
  },
  "watchers.triggers.history": {
    "input": {
      "id": "sample",
      "limit": 0
    },
    "output": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      },
      "runs": [
        {}
      ]
    }
  },
  "watchers.triggers.list": {
    "input": {},
    "output": {
      "ownership": "local",
      "triggers": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "watching": "sample",
          "state": "sample",
          "firedCount": 0,
          "lastFiredAt": "sample",
          "nextCheckAt": "sample",
          "lastError": "sample",
          "droppedLines": 0,
          "owedBatches": 0,
          "next": "sample",
          "storedId": "sample"
        }
      ]
    }
  },
  "watchers.triggers.preview": {
    "input": {
      "name": "sample",
      "kind": "sample",
      "command": "sample",
      "match": "sample",
      "url": "sample",
      "path": "sample",
      "every": "sample",
      "then": "sample",
      "say": "sample",
      "deliver": "sample",
      "grant": "sample",
      "definition": "sample"
    },
    "output": {
      "summary": "sample",
      "input": {
        "definition": {}
      }
    }
  },
  "watchers.triggers.reset": {
    "input": {
      "id": "sample"
    },
    "output": {
      "trigger": {
        "id": "sample",
        "label": "sample",
        "kind": "sample",
        "watching": "sample",
        "state": "sample",
        "firedCount": 0,
        "lastFiredAt": "sample",
        "nextCheckAt": "sample",
        "lastError": "sample",
        "droppedLines": 0,
        "owedBatches": 0,
        "next": "sample",
        "storedId": "sample"
      }
    }
  },
  "watchers.triggers.status": {
    "input": {},
    "output": {
      "ownership": "local",
      "records": [
        {
          "id": "sample",
          "label": "sample",
          "kind": "sample",
          "state": "sample"
        }
      ],
      "message": "sample"
    }
  },
  "watchers.update": {
    "input": {
      "watcherId": "sample",
      "label": "sample",
      "kind": "sample",
      "sourceId": "sample",
      "sourceKind": "sample",
      "enabled": false,
      "intervalMs": 0,
      "metadata": {},
      "url": "sample",
      "method": "sample",
      "path": "sample",
      "endpoint": "sample",
      "address": "sample",
      "headers": {}
    },
    "output": {
      "id": "sample",
      "kind": "sample",
      "label": "sample",
      "state": "sample",
      "source": {
        "id": "sample",
        "kind": "sample",
        "label": "sample",
        "enabled": false,
        "createdAt": 0,
        "updatedAt": 0,
        "metadata": {}
      },
      "intervalMs": 0,
      "lastHeartbeatAt": 0,
      "sourceLagMs": 0,
      "sourceStatus": "sample",
      "degradedReason": "sample",
      "lastCheckpoint": "sample",
      "lastError": "sample",
      "metadata": {}
    }
  },
  "web_search.providers.list": {
    "input": {},
    "output": {
      "providers": [
        {
          "id": "sample",
          "label": "sample",
          "capabilities": [
            "sample"
          ],
          "requiresAuth": false,
          "configured": false,
          "note": "sample"
        }
      ],
      "defaultProviderId": "sample"
    }
  },
  "web_search.query": {
    "input": {
      "query": "sample",
      "providerId": "sample",
      "maxResults": 0,
      "verbosity": "sample",
      "region": "sample",
      "safeSearch": "sample",
      "timeRange": "sample",
      "includeInstantAnswer": false,
      "includeEvidence": false,
      "evidenceTopN": 0,
      "evidenceExtract": "sample",
      "fresh": false
    },
    "output": {
      "providerId": "sample",
      "providerLabel": "sample",
      "query": "sample",
      "verbosity": "sample",
      "results": [
        {
          "rank": 0,
          "url": "sample",
          "title": "sample",
          "snippet": "sample",
          "displayUrl": "sample",
          "domain": "sample",
          "type": "sample",
          "providerId": "sample",
          "metadata": {},
          "evidence": [
            {
              "url": "sample",
              "extract": "sample",
              "content": "sample",
              "tokensUsed": 0,
              "status": 0,
              "contentType": "sample",
              "truncated": false,
              "metadata": {}
            }
          ]
        }
      ],
      "instantAnswer": {
        "heading": "sample",
        "answer": "sample",
        "abstract": "sample",
        "source": "sample",
        "url": "sample",
        "image": "sample",
        "type": "sample",
        "related": [
          {
            "text": "sample",
            "url": "sample"
          }
        ],
        "metadata": {}
      },
      "metadata": {}
    }
  },
  "work.branch.discard": {
    "input": {
      "work": "sample"
    },
    "output": {
      "title": "sample",
      "branch": "sample"
    }
  },
  "work.branch.merge": {
    "input": {
      "work": "sample"
    },
    "output": {
      "title": "sample",
      "branch": "sample"
    }
  },
  "work.list": {
    "input": {},
    "output": {
      "projectId": "sample",
      "works": [
        {
          "id": "sample",
          "title": "sample",
          "goal": "sample",
          "state": "sample",
          "criteria": [
            "sample"
          ]
        }
      ]
    }
  },
  "work.plan.approve": {
    "input": {
      "work": "sample",
      "as": "sample"
    },
    "output": {
      "title": "sample"
    }
  },
  "work.plan.discard": {
    "input": {
      "work": "sample"
    },
    "output": {
      "title": "sample"
    }
  },
  "work.plan.redo": {
    "input": {
      "work": "sample"
    },
    "output": {
      "title": "sample"
    }
  },
  "work.plan.step.drop": {
    "input": {
      "work": "sample",
      "step": "sample"
    },
    "output": {
      "title": "sample"
    }
  },
  "work.plan.step.edit": {
    "input": {
      "work": "sample",
      "step": "sample",
      "brief": "sample"
    },
    "output": {
      "title": "sample"
    }
  },
  "work.plan.step.move": {
    "input": {
      "work": "sample",
      "step": "sample",
      "position": 0
    },
    "output": {
      "title": "sample"
    }
  },
  "work.target": {
    "input": {
      "work": "sample",
      "operation": "execution",
      "zone": "sample"
    },
    "output": {
      "summary": "sample",
      "title": "sample",
      "input": {}
    }
  },
  "workLedger.execution.cancel": {
    "input": {
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      }
    },
    "output": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.resume": {
    "input": {
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      }
    },
    "output": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.start": {
    "input": {
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      }
    },
    "output": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.execution.status": {
    "input": {
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      }
    },
    "output": {
      "kind": "execution",
      "projectId": "sample",
      "workId": "sample",
      "attemptId": "sample",
      "expectedRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentRevision": {
        "work": 0,
        "criteria": 0,
        "attempt": 0
      },
      "currentAttempt": false,
      "stale": false,
      "state": "prepared",
      "recovery": "available",
      "receipt": {
        "contractId": "sample",
        "ownerAgentId": "sample"
      },
      "integration": {
        "state": "live",
        "contractId": "sample",
        "isolation": "worktree",
        "units": [
          {
            "unitId": "sample",
            "groupId": "sample",
            "attemptOf": "sample",
            "attemptIndex": 0,
            "unitStatus": "pending",
            "latestCheck": {
              "id": "sample",
              "at": 0,
              "trigger": "turn-end",
              "result": "pass"
            },
            "item": {
              "state": "recorded",
              "itemId": "sample",
              "workstreamId": "sample",
              "integration": "unrecorded",
              "mergeHash": "sample",
              "worktreePath": "sample",
              "worktreeBranch": "sample",
              "worktreeKept": false,
              "conflictFiles": [
                "sample"
              ]
            }
          }
        ]
      },
      "settlement": {
        "state": "pending",
        "evidenceId": "sample",
        "reportSequence": 0,
        "evidenceSequence": 0,
        "reason": "artifact-outside-tree"
      },
      "progress": {
        "status": "queued",
        "sessionMode": false,
        "semanticState": "deciding",
        "stage": "sample",
        "retrying": false,
        "units": {
          "total": 0,
          "passed": 0,
          "failed": 0
        },
        "criteria": {
          "total": 0,
          "met": 0,
          "unmet": 0,
          "unshown": 0
        }
      }
    }
  },
  "workLedger.history": {
    "input": {
      "projectId": "sample",
      "afterSequence": 0,
      "throughSequence": 0
    },
    "output": {
      "projectId": "sample",
      "afterSequence": 0,
      "cursor": 0,
      "throughSequence": 0,
      "provenance": "available",
      "hasMore": false,
      "events": [
        {
          "sequence": 0,
          "type": "create",
          "actorId": "sample",
          "requestId": "sample",
          "workId": "sample",
          "attemptId": "sample",
          "at": 0,
          "work": {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "source": {
              "version": 1,
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputId": "sample",
              "sessionId": "sample"
            },
            "revision": 0,
            "criteriaRevision": 0,
            "reportedState": "pending",
            "currentAttemptId": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "attempts": [
            {
              "id": "sample",
              "workId": "sample",
              "predecessorId": "sample",
              "ownerId": "sample",
              "revision": 0,
              "state": "active",
              "report": "sample",
              "blocker": "sample",
              "createdAt": 0,
              "updatedAt": 0
            }
          ],
          "evidence": {
            "id": "sample",
            "target": {
              "workId": "sample",
              "workRevision": 0,
              "criteriaRevision": 0,
              "attemptId": "sample",
              "attemptRevision": 0
            },
            "outcome": "verified",
            "reason": "sample",
            "references": [
              {
                "kind": "decision",
                "ref": "sample",
                "digest": "sample"
              }
            ],
            "source": "host_check",
            "criteriaResults": [
              {
                "criterionIndex": 0,
                "status": "satisfied",
                "references": [
                  "sample"
                ]
              }
            ],
            "actorId": "sample",
            "at": 0
          },
          "reason": "sample"
        }
      ]
    }
  },
  "workLedger.intake.admit": {
    "input": {
      "inputId": "sample",
      "sourceRevision": "sample"
    },
    "output": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.cancel": {
    "input": {
      "inputId": "sample",
      "sourceRevision": "sample"
    },
    "output": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.capture": {
    "input": {
      "requestId": "sample",
      "inputId": "sample",
      "text": "sample",
      "continuation": {
        "sessionId": "sample",
        "selectedDiff": {
          "kind": "session",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "fileIndex": 0,
          "hunkIndex": 0
        }
      },
      "unsupportedSources": [
        {
          "kind": "image",
          "label": "sample"
        }
      ],
      "attachments": [
        {
          "artifactId": "sample",
          "label": "sample"
        }
      ]
    },
    "output": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.get": {
    "input": {
      "inputId": "sample"
    },
    "output": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.intake.resume": {
    "input": {
      "inputId": "sample",
      "sourceRevision": "sample"
    },
    "output": {
      "kind": "captured",
      "projectId": "sample",
      "requestId": "sample",
      "sourceRef": {
        "version": 1,
        "inputId": "sample",
        "sourceId": "sample",
        "sourceRevision": "sample",
        "sessionId": "sample",
        "classic": {
          "provenance": "owner",
          "policy": "Hybrid",
          "reason": "selected"
        },
        "continuation": {
          "version": 2,
          "sessionId": "sample",
          "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "selectedDiff": {
            "kind": "session",
            "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fileIndex": 0,
            "hunkIndex": 0
          }
        }
      }
    }
  },
  "workLedger.project": {
    "input": {},
    "output": {
      "projectId": "sample"
    }
  },
  "workLedger.snapshot": {
    "input": {
      "projectId": "sample"
    },
    "output": {
      "projectId": "sample",
      "revision": 0,
      "cursor": 0,
      "provenance": "available",
      "works": [
        {
          "work": {
            "id": "sample",
            "title": "sample",
            "goal": "sample",
            "criteria": [
              "sample"
            ],
            "source": {
              "version": 1,
              "sourceId": "sample",
              "sourceRevision": "sample",
              "inputId": "sample",
              "sessionId": "sample"
            },
            "revision": 0,
            "criteriaRevision": 0,
            "reportedState": "pending",
            "currentAttemptId": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "attempt": {
            "id": "sample",
            "workId": "sample",
            "predecessorId": "sample",
            "ownerId": "sample",
            "revision": 0,
            "state": "active",
            "report": "sample",
            "blocker": "sample",
            "createdAt": 0,
            "updatedAt": 0
          },
          "verification": {
            "state": "unverified",
            "reason": "sample",
            "evidence": {
              "id": "sample",
              "target": {
                "workId": "sample",
                "workRevision": 0,
                "criteriaRevision": 0,
                "attemptId": "sample",
                "attemptRevision": 0
              },
              "outcome": "verified",
              "reason": "sample",
              "references": [
                {
                  "kind": "decision",
                  "ref": "sample",
                  "digest": "sample"
                }
              ],
              "source": "host_check",
              "criteriaResults": [
                {
                  "criterionIndex": 0,
                  "status": "satisfied",
                  "references": [
                    "sample"
                  ]
                }
              ],
              "actorId": "sample",
              "at": 0
            }
          },
          "attention": [
            {
              "kind": "blocked",
              "reason": "sample"
            }
          ]
        }
      ]
    }
  },
  "workLedger.submission.get": {
    "input": {
      "requestId": "sample"
    },
    "output": {
      "kind": "found",
      "receipt": {
        "projectId": "sample",
        "requestId": "sample",
        "inputId": "sample",
        "ledgerRevision": 0,
        "workId": "sample",
        "attemptId": "sample",
        "expectedRevision": {
          "work": 0,
          "criteria": 0,
          "attempt": 0
        },
        "source": {
          "version": 1,
          "sourceId": "sample",
          "sourceRevision": "sample",
          "sessionId": "sample"
        },
        "goal": "sample",
        "criteria": [
          "sample"
        ]
      }
    }
  },
  "workLedger.submit": {
    "input": {
      "requestId": "sample",
      "inputId": "sample",
      "expectedRevision": 0,
      "goal": "sample",
      "criteria": [
        "sample"
      ]
    },
    "output": {
      "kind": "submitted",
      "replayed": false,
      "receipt": {
        "projectId": "sample",
        "requestId": "sample",
        "inputId": "sample",
        "ledgerRevision": 0,
        "workId": "sample",
        "attemptId": "sample",
        "expectedRevision": {
          "work": 0,
          "criteria": 0,
          "attempt": 0
        },
        "source": {
          "version": 1,
          "sourceId": "sample",
          "sourceRevision": "sample",
          "sessionId": "sample"
        },
        "goal": "sample",
        "criteria": [
          "sample"
        ]
      }
    }
  },
  "workLedger.turn.cancel": {
    "input": {
      "projectId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample"
    },
    "output": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.session": {
    "input": {
      "sessionId": "sample"
    },
    "output": {
      "kind": "legacy"
    }
  },
  "workLedger.turn.start": {
    "input": {
      "projectId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "permissionMode": "ask-me"
    },
    "output": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.startAgent": {
    "input": {
      "projectId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "permissionMode": "ask-me"
    },
    "output": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workLedger.turn.status": {
    "input": {
      "projectId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample"
    },
    "output": {
      "projectId": "sample",
      "requestId": "sample",
      "inputId": "sample",
      "sourceRevision": "sample",
      "state": "preparing",
      "sessionId": "sample",
      "brokerInputId": "sample",
      "correlationId": "sample",
      "failure": {
        "summary": "sample",
        "retryable": false
      }
    }
  },
  "workspaces.projects.list": {
    "input": {},
    "output": {
      "projects": [
        {
          "root": "sample",
          "label": "sample",
          "daemonFolder": false,
          "reachable": false
        }
      ]
    }
  },
  "workspaces.registrations.add": {
    "input": {
      "root": "sample",
      "label": "sample",
      "origin": "sample",
      "checkpointEligible": false
    },
    "output": {
      "workspace": {
        "root": "sample",
        "registeredAt": "sample",
        "label": "sample",
        "origin": "sample",
        "checkpointEligible": false,
        "nativeScope": {
          "id": "sample",
          "canonicalRoot": "sample",
          "generation": 0
        },
        "reachable": false
      },
      "alreadyRegistered": false,
      "nativeScopeGranted": false
    }
  },
  "workspaces.registrations.list": {
    "input": {},
    "output": {
      "workspaces": [
        {
          "root": "sample",
          "registeredAt": "sample",
          "label": "sample",
          "origin": "sample",
          "checkpointEligible": false,
          "nativeScope": {
            "id": "sample",
            "canonicalRoot": "sample",
            "generation": 0
          },
          "reachable": false
        }
      ],
      "declines": [
        {
          "root": "sample",
          "declinedAt": "sample"
        }
      ]
    }
  },
  "workspaces.registrations.remove": {
    "input": {
      "root": "sample"
    },
    "output": {
      "root": "sample",
      "removed": false
    }
  },
  "workspaces.resolve": {
    "input": {
      "path": "sample",
      "mainWorktreeRoot": "sample"
    },
    "output": {
      "path": "sample",
      "status": "covered",
      "coveredBy": "sample",
      "declinedRoot": "sample",
      "viaWorktreeLink": false,
      "reason": "sample"
    }
  },
  "worktrees.discard": {
    "input": {
      "path": "sample",
      "project": "sample"
    },
    "output": {
      "path": "sample",
      "ok": false,
      "branch": "sample",
      "preservedCommit": "sample",
      "discardedAt": 0,
      "detail": "sample"
    }
  },
  "worktrees.setup.run": {
    "input": {
      "path": "sample",
      "project": "sample"
    },
    "output": {
      "path": "sample",
      "setup": {
        "state": "skipped",
        "startedAt": 0,
        "completedAt": 0,
        "steps": [
          {
            "kind": "command",
            "label": "sample",
            "ok": false,
            "exitCode": 0,
            "output": "sample"
          }
        ],
        "error": "sample"
      },
      "projectCommandsNotUsed": "sample"
    }
  },
  "worktrees.snapshot": {
    "input": {
      "project": "sample"
    },
    "output": {
      "summary": {
        "total": 0,
        "active": 0,
        "paused": 0,
        "kept": 0,
        "sessionAttached": 0,
        "taskAttached": 0,
        "agentOwned": 0,
        "orchestratorOwned": 0,
        "manualOwned": 0
      },
      "records": [
        {
          "path": "sample",
          "kind": "agent",
          "state": "active",
          "ownerId": "sample",
          "sessionId": "sample",
          "taskId": "sample",
          "setup": {
            "state": "skipped",
            "startedAt": 0,
            "completedAt": 0,
            "steps": [
              {
                "kind": "command",
                "label": "sample",
                "ok": false,
                "exitCode": 0,
                "output": "sample"
              }
            ],
            "error": "sample"
          },
          "updatedAt": 0
        }
      ]
    }
  }
} as const;

/** Typed input for a method id, straight from the contract's IO ratchet. */
export type WebuiMethodInput<TMethodId extends OperatorMethodId> = OperatorMethodInput<TMethodId>;
/** Typed output for a method id, straight from the contract's IO ratchet. */
export type WebuiMethodOutput<TMethodId extends OperatorMethodId> = OperatorMethodOutput<TMethodId>;
