/**
 * The smaller settings sections. Each one gathers the panels that used to sit
 * on the Admin and Providers pages (or were their own page) and the config
 * groups sections.ts assigns to it.
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Smartphone } from 'lucide-react';
import { GOODVIBES_BASE_URL, WEBUI_VERSION, invokeMethod, client as platformClient } from '../../../../lib/goodvibes';
import { queryKeys } from '../../../../lib/queries';
import { bestTitle } from '../../../../lib/object';
import { providerOptionsFromResponse, sortProvidersConfiguredFirst } from '../../../../lib/provider-models';
import { useWebUiPreferences } from '../../../../lib/ui-preferences';
import { modeInForceLine, useDaemonModeInForce } from '../../../../lib/mode-in-force';
import type { ViewId } from '../../../../lib/router';
import { AccountsPanel } from '../../../AccountsPanel';
import { CredentialStatusPanel } from '../../../CredentialStatusPanel';
import { ErrorState } from '../../../feedback/ErrorState';
import { SkeletonBlock } from '../../../feedback/SkeletonBlock';
import { VoiceSettings } from '../../../voice/VoiceSettings';
import { Button } from '../../../ui/Button';
import { Select } from '../../../ui/Select';
import { StatusDot } from '../../../ui/StatusDot';
import { Toggle } from '../../../ui/Toggle';
import { MemoryDiagnostics } from '../../MemoryDiagnostics';
import { PermissionRules } from '../../PermissionRules';
import { PermissionModeCards } from '../../PermissionModeCards';
import { NotificationSettings } from '../../NotificationSettings';
import { PairingTokensSettings } from '../../PairingTokensSettings';
import { PowerSettings } from '../../PowerSettings';
import { TailscaleSettings } from '../../TailscaleSettings';
import { CloudflareSettings } from '../../CloudflareSettings';
import { SecureAddressSettings } from '../../SecureAddressSettings';
import { MailAccountSettings } from '../../MailAccountSettings';
import { DaemonUpdates } from '../../DaemonUpdates';
import { PrincipalsView } from '../../../../views/principals/PrincipalsView';
import { ConfigGroupList, useConfigSettings } from '../ConfigSettings';
import { ReadableValue, SettingRow, SettingsBlock } from '../parts';
import { groupsForSection, type SettingsSectionId } from '../sections';
import { CheckInSettings } from '../../../../views/checkin/CheckInView';

function SectionConfig({ id, emptyText }: { id: SettingsSectionId; emptyText?: string }) {
  const { groups } = useConfigSettings();
  return <ConfigGroupList groups={groupsForSection(id, groups)} emptyText={emptyText} />;
}

export function DevicesSection({ onOpenView }: { onOpenView: (view: ViewId) => void }) {
  const { groups } = useConfigSettings();
  // PowerSettings renders the live sleep-inhibitor panel and toggle for power.keepAwake;
  // omit that key from the schema list below so it is never shown twice on the same screen.
  const deviceGroups = useMemo(() => groupsForSection('devices', groups).map((group) => (
    group.id === 'power'
      ? { ...group, plainRows: group.plainRows.filter((row) => row.key !== 'power.keepAwake') }
      : group
  )), [groups]);
  return (
    <>
      <PairingTokensSettings />
      <SettingsBlock title="This browser as a phone node" description="Offer this device's camera, screen, location and clipboard to the agent, one confirmed request at a time.">
        <div className="settings-rows">
          <SettingRow
            label="Phone node"
            description="Opens as its own page: it stays connected while that page is open."
            control={(
              <Button size="sm" icon={<Smartphone />} onClick={() => onOpenView('phone')}>
                Open
              </Button>
            )}
          />
        </div>
      </SettingsBlock>
      <PowerSettings />
      <ConfigGroupList groups={deviceGroups} />
    </>
  );
}

export function PeopleSection() {
  return <PrincipalsView />;
}

/**
 * The decision model behind "Jev decides" (the judgment.* settings), on its own
 * as an advanced section: who answers is set once, in Permissions.
 */
/**
 * Decision models (advanced): first what is in force now, in the daemon's own
 * words (the same reading the header chip shows), then the decision model's
 * settings with the choice of model first and the call-volume alerts last.
 */
export function DecisionModelsSection() {
  const { groups } = useConfigSettings();
  const words = useDaemonModeInForce().data?.words;
  const ordered = useMemo(() => groupsForSection('decision-models', groups).map((group) => ({
    ...group,
    plainRows: [...group.plainRows].sort((a, b) => decisionRowRank(a.key) - decisionRowRank(b.key)),
  })), [groups]);
  return (
    <>
      {words && (
        <SettingsBlock title="In force now" description={`Permissions: ${modeInForceLine(words)}`}>
          <p className="settings-empty">{words.sentence}</p>
        </SettingsBlock>
      )}
      <ConfigGroupList groups={ordered} emptyText="No decision model settings reported." />
    </>
  );
}

/** The order a person meets the decision model's settings in: which model, then how it is reached, then its rules, then the alerts. */
function decisionRowRank(key: string): number {
  // A decision model set aside (carried from "No Decision Model") is offered back before the choice of model.
  const order = ['judgment.noDecisionModel', 'judgment.setAside', 'judgment.model', 'judgment.backend', 'judgment.endpoint', 'judgment.policy', 'judgment.fallbacks', 'judgment.decisionDeadlineMs'];
  const at = order.findIndex((prefix) => key === prefix || key.startsWith(`${prefix}.`));
  if (key.startsWith('judgment.volumeMonitor')) return 1000;
  return at === -1 ? 500 : at;
}

export function CredentialsSection() {
  const accounts = useQuery({ queryKey: queryKeys.accounts, queryFn: () => platformClient.operator.accounts.snapshot() });
  return (
    <>
      <CredentialStatusPanel />
      <AccountsPanel
        data={accounts.data}
        isLoading={accounts.isLoading}
        isError={accounts.isError}
        error={accounts.error}
        onRetry={() => void accounts.refetch()}
      />
      <SectionConfig id="credentials" />
    </>
  );
}

export function UsageSection() {
  const providers = useQuery({ queryKey: queryKeys.providers, queryFn: () => platformClient.operator.providers.list() });
  const options = useMemo(() => sortProvidersConfiguredFirst(providerOptionsFromResponse(providers.data)), [providers.data]);
  const [picked, setPicked] = useState('');
  const providerId = picked || options[0]?.id || '';
  const usage = useQuery({
    queryKey: ['providers', providerId, 'usage'],
    enabled: Boolean(providerId),
    queryFn: () => platformClient.operator.providers.usage(providerId),
  });

  return (
    <>
      <SettingsBlock
        title="Provider usage"
        description="What the daemon has recorded for one provider."
        actions={options.length > 0 ? (
          <Select
            aria-label="Provider"
            value={providerId}
            placement="bottom-end"
            options={options.map((o) => ({ value: o.id, label: bestTitle(o.value, o.id) }))}
            onChange={setPicked}
          />
        ) : undefined}
      >
        {providers.isError ? (
          <ErrorState error={providers.error} title="Failed to load providers" onRetry={() => void providers.refetch()} />
        ) : !providerId ? (
          providers.isLoading
            ? <SkeletonBlock variant="text" lines={3} />
            : <p className="settings-empty">No providers are registered with the daemon.</p>
        ) : usage.isLoading ? (
          <SkeletonBlock variant="text" lines={3} />
        ) : usage.isError ? (
          <ErrorState error={usage.error} title="Usage unavailable" onRetry={() => void usage.refetch()} />
        ) : (
          <ReadableValue value={usage.data} title="Usage" empty="No usage recorded for this provider." />
        )}
      </SettingsBlock>
      <SectionConfig id="usage" />
    </>
  );
}

export function VoiceSection() {
  const [preferences, setPreference] = useWebUiPreferences();
  return (
    <>
      <div className="settings-embed settings-embed--voice"><VoiceSettings /></div>
      <SettingsBlock title="This browser" description="Applies to this browser only.">
        <div className="settings-rows">
          <SettingRow
            label="Dictate with this browser's speech service"
            description="Used only while the daemon has no speech-to-text provider. It sends what you say to the browser's maker to be written out. On: the mic dictates in one tap; off: the mic asks first."
            control={(
              <Toggle
                checked={preferences.browserDictation}
                aria-label="Dictate with this browser's speech service"
                onChange={(on) => setPreference('browserDictation', on)}
              />
            )}
          />
        </div>
      </SettingsBlock>
      <SectionConfig id="voice" />
    </>
  );
}

export function NotificationsSection() {
  return (
    <>
      <NotificationSettings />
      <SectionConfig id="schedules" />
    </>
  );
}

export function CheckinsSection() {
  return (
    <>
      <CheckInSettings />
      <SectionConfig id="checkins" />
    </>
  );
}

export function AutomationSection() {
  return <SectionConfig id="automation" emptyText="No automation or watcher settings reported." />;
}

export function ToolsSection({ onOpenView }: { onOpenView: (view: ViewId, options?: { readonly tab?: string }) => void }) {
  return (
    <>
      <SettingsBlock title="Tool servers (MCP)" description="Server trust, roles, and per-tool rules live in Tools and extensions.">
        <div className="settings-rows">
          <SettingRow
            label="Tool servers (MCP)"
            description="Review connected MCP servers, trust modes, and blocked tools."
            control={<Button size="sm" onClick={() => onOpenView('places', { tab: 'tools' })}>Open Tools and extensions</Button>}
          />
        </div>
      </SettingsBlock>
      <SectionConfig id="tools" emptyText="No tool or agent settings reported." />
    </>
  );
}

export function SessionsSection() {
  return <SectionConfig id="sessions" emptyText="No session or history settings reported." />;
}

export function ChannelsSection() {
  return <SectionConfig id="channels" emptyText="No channel settings reported." />;
}

export function MailSection() {
  return (
    <>
      <MailAccountSettings />
      <SectionConfig id="mail" />
    </>
  );
}

export function PaymentsSection() {
  return <SectionConfig id="payments" emptyText="No payment settings reported." />;
}

export function DaemonSection() {
  return (
    <>
      <DaemonUpdates />
      <SectionConfig id="daemon" emptyText="No daemon or telemetry settings reported." />
    </>
  );
}

export function MemorySection() {
  const [preferences, setPreference] = useWebUiPreferences();
  return (
    <>
      <SettingsBlock title="In chat" description="Applies to this browser only.">
        <div className="settings-rows">
          <SettingRow
            label="Memory provenance chips"
            description="When a reply used memories, show a small chip under it that lists which ones."
            control={(
              <Toggle
                checked={preferences.memoryProvenanceChipEnabled}
                aria-label="Memory provenance chips"
                onChange={(on) => setPreference('memoryProvenanceChipEnabled', on)}
              />
            )}
          />
        </div>
      </SettingsBlock>
      <SectionConfig id="memory" />
      <MemoryDiagnostics />
    </>
  );
}

/** Opens with the four modes and what each means; everything else is under Advanced (ux A7.5). */
export function PermissionsSection({ onOpenView }: { onOpenView: (view: ViewId, options?: { readonly tab?: string }) => void }) {
  return (
    <>
      <PermissionModeCards />
      <details className="dv-disclosure permission-advanced">
        <summary className="dv-disclosure__summary">Advanced</summary>
        <div className="dv-disclosure__body">
          <PermissionRules />
          {/* The tool servers, their trust, roles and tool rules: the Tools and extensions place, the group's one web view. */}
          <SettingRow
            label="Tool servers (MCP)"
            description="Their trust, role and which of their tools are blocked are kept in Tools and extensions."
            control={<Button size="sm" onClick={() => onOpenView('places', { tab: 'tools' })}>Open Tools and extensions</Button>}
          />
          <SectionConfig id="safety" emptyText="No permission settings reported." />
        </div>
      </details>
    </>
  );
}

export function NetworkSection() {
  return (
    <>
      <TailscaleSettings />
      <CloudflareSettings />
      <SectionConfig id="network" />
    </>
  );
}

/** Secure address: an https address for phones, the four ways explained, then this machine's own settings of it. */
export function SecureAddressSection() {
  return (
    <>
      <SecureAddressSettings />
      <SectionConfig id="secure-address" />
    </>
  );
}

export function AllSettingsSection() {
  return (
    <>
      {/* Triggers, and recovering one that gave up, are in Automation (AutomationPanel.tsx). */}
      <SectionConfig id="all" emptyText="Every setting the daemon reports has a home in another section." />
    </>
  );
}

export function AboutSection({ realtimeError }: { realtimeError?: string | null }) {
  const status = useQuery({ queryKey: queryKeys.status, queryFn: () => platformClient.operator.control.status() });
  const localAuth = useQuery({ queryKey: queryKeys.localAuth, queryFn: () => invokeMethod('local_auth.status') });

  return (
    <>
      <SettingsBlock title="Connection" description="How this browser reaches your daemon.">
        <div className="settings-rows" aria-live="polite" aria-label="Surface runtime status">
          <SettingRow label="Daemon origin" control={<span className="settings-row__value settings-mono">{GOODVIBES_BASE_URL}</span>} />
          <SettingRow
            label="Live updates"
            description={realtimeError ?? 'The realtime event stream is connected.'}
            control={(
              <span className="settings-row__value">
                <StatusDot tone={realtimeError ? 'warn' : 'ok'} />
                {realtimeError ? 'Degraded' : 'Listening'}
              </span>
            )}
          />
          <SettingRow label="Web app version" control={<span className="settings-row__value settings-mono">{WEBUI_VERSION ?? 'unknown'}</span>} />
        </div>
      </SettingsBlock>

      <SettingsBlock title="Daemon status">
        {status.isPending ? (
          <SkeletonBlock variant="text" lines={4} />
        ) : status.error ? (
          <ErrorState error={status.error} onRetry={() => status.refetch()} title="Daemon status unavailable" />
        ) : (
          <ReadableValue value={status.data} title="Daemon Status" />
        )}
      </SettingsBlock>

      <SettingsBlock title="Local sign-in" description="The daemon's own local account, if it has one.">
        {localAuth.isPending ? (
          <SkeletonBlock variant="text" lines={3} />
        ) : localAuth.error ? (
          <ErrorState error={localAuth.error} onRetry={() => localAuth.refetch()} title="Local auth unavailable" />
        ) : (
          <ReadableValue value={localAuth.data} title="Local Auth" />
        )}
      </SettingsBlock>
    </>
  );
}
