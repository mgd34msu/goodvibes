/**
 * Live child agents and rolling recent activity for Work details (contracts
 * and parent fleet processes). Defensive over optional daemon fields so older
 * daemons render nothing extra.
 */
import type { FleetProcessNode } from '../../lib/goodvibes';
import { formatDurationMs, isTerminalState } from '../../lib/fleet';
import { DetailSection } from '../../components/data-view/DataView';
import { Row, RowList } from '../../components/ui/Row';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import type { ContractRecord } from './ContractTree';
import type { WebProcessOrigin } from './ProcessDetail';
import { fleetStatePhrase, fleetTone, whenLabel } from './work-items';

export interface LiveActivityEntry {
  readonly at: number;
  readonly text: string;
  readonly agentLabel?: string;
}

export interface WorkRunChildSummary {
  readonly id: string;
  readonly label: string;
  readonly role?: string;
  readonly model?: string;
  readonly state: string;
  readonly activity?: string;
  readonly elapsedMs?: number;
  readonly startedAt?: number;
  readonly toolCalls?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly recentActivity?: readonly LiveActivityEntry[];
}

export interface WorkRunLiveSummary {
  readonly workId: string;
  readonly contractId?: string;
  readonly planningPhase?: string;
  readonly statusLine?: string;
  readonly origin?: WebProcessOrigin;
  readonly recentActivity: readonly LiveActivityEntry[];
  readonly activeChildren: readonly WorkRunChildSummary[];
}

/** Merge persisted contract clientOrigin with live fleet/run origin (overlaying live `alive` so `[dead]` renders cleanly). */
export function mergeContractOrigin(
  contractOrigin: WebProcessOrigin | undefined,
  fleetOrigin: WebProcessOrigin | undefined,
): WebProcessOrigin | undefined {
  if (!contractOrigin) return fleetOrigin;
  if (!fleetOrigin) return contractOrigin;
  return {
    ...fleetOrigin,
    ...contractOrigin,
    ...(fleetOrigin.alive !== undefined ? { alive: fleetOrigin.alive } : {}),
    ...(fleetOrigin.detached !== undefined && contractOrigin.detached === undefined ? { detached: fleetOrigin.detached } : {}),
  };
}

function parseOrigin(raw: unknown): WebProcessOrigin | undefined {
  const candidate = asRecord(raw);
  if (!candidate) return undefined;
  const host = asText(candidate['host']) || undefined;
  const program = asText(candidate['program']) || undefined;
  const rawPid = candidate['pid'];
  const pid = typeof rawPid === 'number' && Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
  const device = asText(candidate['device']) || undefined;
  const principal = asText(candidate['principal']) || undefined;
  const projectRoot = asText(candidate['projectRoot']) || undefined;
  const detached = typeof candidate['detached'] === 'boolean' ? candidate['detached'] : undefined;
  const alive = typeof candidate['alive'] === 'boolean' ? candidate['alive'] : undefined;
  if (!host && !program && pid === undefined && !device && !principal && !projectRoot && detached === undefined && alive === undefined) {
    return undefined;
  }
  return { host, program, pid, device, principal, projectRoot, detached, alive };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseActivityList(raw: unknown, fallbackLabel?: string): readonly LiveActivityEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveActivityEntry[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const text = asText(rec?.['text']);
    const at = asNum(rec?.['at']);
    if (!text || at === undefined) continue;
    const label = asText(rec?.['agentLabel']) || fallbackLabel || undefined;
    out.push({ at, text, ...(label ? { agentLabel: label } : {}) });
  }
  return out;
}

/** Parse live work runs from a `capabilities.run` `work.list` response. */
export function parseWorkListRuns(response: unknown): readonly WorkRunLiveSummary[] {
  const outer = asRecord(response);
  const data = asRecord(outer?.['data']);
  const works = Array.isArray(data?.['works']) ? data['works'] : [];
  const out: WorkRunLiveSummary[] = [];
  for (const rawWork of works) {
    const work = asRecord(rawWork);
    const workId = asText(work?.['id']);
    if (!workId) continue;
    const run = asRecord(work?.['run']);
    if (!run) continue;
    const contractId = asText(run['contractId']) || undefined;
    const planningPhase = asText(run['planningPhase']) || undefined;
    const statusLine = asText(run['statusLine']) || undefined;
    const origin = parseOrigin(run['origin'] ?? work?.['origin']);
    const recentActivity = parseActivityList(run['recentActivity']);
    const rawChildren = Array.isArray(run['activeChildren']) ? run['activeChildren'] : [];
    const activeChildren: WorkRunChildSummary[] = [];
    for (const rawChild of rawChildren) {
      const child = asRecord(rawChild);
      const id = asText(child?.['id']);
      const label = asText(child?.['label']) || asText(child?.['name']) || id;
      if (!id && !label) continue;
      const role = asText(child?.['role']) || undefined;
      const model = asText(child?.['model']) || undefined;
      const state = asText(child?.['state']) || asText(child?.['status']) || 'running';
      const activity = asText(child?.['activity']) || undefined;
      const elapsedMs = asNum(child?.['elapsedMs']);
      const startedAt = asNum(child?.['startedAt']);
      const toolCalls = asNum(child?.['toolCalls']);
      const inputTokens = asNum(child?.['inputTokens']);
      const outputTokens = asNum(child?.['outputTokens']);
      const cacheReadTokens = asNum(child?.['cacheReadTokens']);
      const childRecent = parseActivityList(child?.['recentActivity'], label || role || id);
      activeChildren.push({
        id: id || label,
        label,
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        state,
        ...(activity ? { activity } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(childRecent.length > 0 ? { recentActivity: childRecent } : {}),
      });
    }
    out.push({
      workId,
      ...(contractId ? { contractId } : {}),
      ...(planningPhase ? { planningPhase } : {}),
      ...(statusLine ? { statusLine } : {}),
      ...(origin ? { origin } : {}),
      recentActivity,
      activeChildren,
    });
  }
  return out;
}

export function findWorkRunForContract(
  runs: readonly WorkRunLiveSummary[] | undefined,
  contractId: string | undefined,
): WorkRunLiveSummary | undefined {
  if (!runs || !contractId) return undefined;
  return runs.find((run) => run.contractId === contractId);
}

export function findWorkChildForNode(
  runs: readonly WorkRunLiveSummary[] | undefined,
  nodeId: string,
): WorkRunChildSummary | undefined {
  if (!runs) return undefined;
  for (const run of runs) {
    const child = run.activeChildren.find((entry) => entry.id === nodeId);
    if (child) return child;
  }
  return undefined;
}

/** Collect every known child agent id referenced by a contract record and its live work run. */
export function collectContractAgentIds(
  contract: ContractRecord | undefined,
  workRun?: WorkRunLiveSummary,
): readonly string[] {
  const ids = new Set<string>();
  if (contract) {
    for (const unit of contract.units) {
      if (unit.activeAgentId) ids.add(unit.activeAgentId);
      for (const agentId of unit.agentIds) {
        if (agentId) ids.add(agentId);
      }
    }
    const plannerIds = (contract as { readonly plannerAgentIds?: readonly unknown[] }).plannerAgentIds;
    if (Array.isArray(plannerIds)) {
      for (const id of plannerIds) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
    }
  }
  for (const child of workRun?.activeChildren ?? []) {
    if (child.id) ids.add(child.id);
  }
  return [...ids];
}

/** Collect all activity entries recorded on a live work run and its active children. */
export function collectWorkRunActivityEntries(
  workRun?: WorkRunLiveSummary,
  workChild?: WorkRunChildSummary,
): readonly LiveActivityEntry[] {
  const entries: LiveActivityEntry[] = [];
  if (workRun) {
    entries.push(...workRun.recentActivity);
    for (const child of workRun.activeChildren) {
      if (child.recentActivity) entries.push(...child.recentActivity);
    }
  }
  if (workChild?.recentActivity) {
    entries.push(...workChild.recentActivity);
  }
  return entries;
}

/** Collect live child agent fleet nodes belonging to a contract or parent node. */
export function selectChildAgentNodes(
  nodes: readonly FleetProcessNode[],
  options: { readonly contractId?: string; readonly parentId?: string; readonly agentIds?: readonly string[] },
): readonly FleetProcessNode[] {
  const { contractId, parentId, agentIds } = options;
  const contractParent = contractId ? `contract:${contractId}` : undefined;
  const unitPrefix = contractId ? `unit:${contractId}:` : undefined;
  const groupPrefix = contractId ? `group:${contractId}:` : undefined;
  const agentIdSet = new Set((agentIds ?? []).filter(Boolean));
  return nodes.filter((node) => {
    if (node.kind !== 'agent') return false;
    const raw = asRecord(node.raw);
    if (raw?.['contractRole'] === 'owner') return false;
    if (agentIdSet.has(node.id)) return true;
    if (parentId && node.parentId === parentId) return true;
    if (contractId) {
      if (raw?.['contractId'] === contractId) return true;
      if (node.parentId === contractParent) return true;
      if (node.parentId && ((unitPrefix && node.parentId.startsWith(unitPrefix)) || (groupPrefix && node.parentId.startsWith(groupPrefix)))) {
        return true;
      }
    }
    return false;
  });
}

export function formatNodeCurrentActivity(node: FleetProcessNode): string | undefined {
  const act = node.currentActivity;
  if (!act?.text?.trim()) return undefined;
  return act.toolName && !act.text.startsWith(act.toolName)
    ? `${act.toolName}: ${act.text.trim()}`
    : act.text.trim();
}

function readNodeRecentActivity(node: FleetProcessNode): readonly LiveActivityEntry[] {
  const out: LiveActivityEntry[] = [];
  const raw = asRecord(node.raw);
  const nodeObj = asRecord(node);
  const rawFeed = Array.isArray(raw?.['recentActivity'])
    ? raw['recentActivity']
    : Array.isArray(nodeObj?.['recentActivity'])
      ? nodeObj['recentActivity']
      : [];
  for (const entry of parseActivityList(rawFeed, node.label || undefined)) {
    out.push(entry);
  }
  const currentText = formatNodeCurrentActivity(node);
  if (currentText && node.currentActivity) {
    const at = node.currentActivity.at;
    if (!out.some((item) => item.at === at && item.text === currentText)) {
      out.push({ at, text: currentText, ...(node.label ? { agentLabel: node.label } : {}) });
    }
  }
  return out;
}

/** Merge chronological recent activity across fleet nodes and daemon work-run entries, capped to `limit` newest entries. */
export function collectRecentActivity(
  nodes: readonly FleetProcessNode[],
  limit = 12,
  extraEntries: readonly LiveActivityEntry[] = [],
): readonly LiveActivityEntry[] {
  const deduped = new Map<string, LiveActivityEntry>();
  const add = (entry: LiveActivityEntry): void => {
    const key = `${entry.at}:${entry.agentLabel ?? ''}:${entry.text}`;
    if (!deduped.has(key)) deduped.set(key, entry);
  };
  for (const node of nodes) {
    for (const entry of readNodeRecentActivity(node)) add(entry);
  }
  for (const entry of extraEntries) add(entry);
  return [...deduped.values()]
    .sort((a, b) => a.at - b.at)
    .slice(-limit);
}

function compactTokenCount(total: number): string | undefined {
  if (total <= 0) return undefined;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(total >= 10_000 ? 0 : 1)}k tok`;
  return `${total} tok`;
}

function compactTokens(node: FleetProcessNode): string | undefined {
  const usage = node.usage;
  if (!usage) return undefined;
  return compactTokenCount(usage.inputTokens + usage.outputTokens + usage.cacheReadTokens);
}

function childSummaryTone(state: string): StatusTone {
  if (state === 'done' || state === 'completed' || state === 'passed') return 'ok';
  if (state === 'failed') return 'bad';
  if (state === 'stalled' || state === 'awaiting-approval' || state === 'awaiting-owner' || state === 'needs-you' || state === 'plan-waiting') return 'warn';
  if (state === 'cancelled' || state === 'killed' || state === 'stopped' || state === 'idle') return 'idle';
  return 'live';
}

export function ActiveAgentsSection({
  nodes,
  workChildren = [],
  onOpenItem,
}: {
  readonly nodes: readonly FleetProcessNode[];
  readonly workChildren?: readonly WorkRunChildSummary[];
  readonly onOpenItem?: (key: string) => void;
}) {
  const workChildById = new Map(workChildren.map((child) => [child.id, child] as const));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const extraWorkChildren = workChildren.filter((child) => !nodeIds.has(child.id));
  if (nodes.length === 0 && extraWorkChildren.length === 0) return null;

  const activeNodes = nodes.filter((node) => !isTerminalState(node.state));
  const activeExtra = extraWorkChildren.filter((child) => !isTerminalState(child.state as FleetProcessNode['state']));
  const activeCount = activeNodes.length + activeExtra.length;
  const shownNodes = activeCount > 0 ? activeNodes : nodes;
  const shownExtra = activeCount > 0 ? activeExtra : extraWorkChildren;
  const shownCount = shownNodes.length + shownExtra.length;

  return (
    <DetailSection title={activeCount > 0 ? `Active agents (${activeCount})` : `Agents (${shownCount})`}>
      <RowList aria-label="Daemon agents">
        {shownNodes.map((child) => {
          const summary = workChildById.get(child.id);
          const toolCount = Math.max(child.usage?.toolCallCount ?? 0, summary?.toolCalls ?? 0);
          const tokens = compactTokens(child)
            ?? compactTokenCount((summary?.inputTokens ?? 0) + (summary?.outputTokens ?? 0) + (summary?.cacheReadTokens ?? 0));
          const activity = child.currentActivity?.text?.trim() || summary?.activity;
          const elapsedMs = typeof child.elapsedMs === 'number' && child.elapsedMs > 0 ? child.elapsedMs : summary?.elapsedMs;
          const meta = [
            child.model ?? summary?.model,
            fleetStatePhrase(child.state),
            activity,
            toolCount > 0 ? `${toolCount} tool${toolCount === 1 ? '' : 's'}` : undefined,
            tokens,
            typeof elapsedMs === 'number' && elapsedMs > 0 ? formatDurationMs(elapsedMs) : undefined,
          ].filter(Boolean).join(' · ');
          return (
            <Row
              key={child.id}
              leading={<StatusDot tone={fleetTone(child)} />}
              title={child.label || summary?.label || child.id}
              meta={meta || undefined}
              onSelect={onOpenItem ? () => onOpenItem(`fleet:${child.id}`) : undefined}
            />
          );
        })}
        {shownExtra.map((child) => {
          const toolCount = child.toolCalls ?? 0;
          const tokens = compactTokenCount((child.inputTokens ?? 0) + (child.outputTokens ?? 0) + (child.cacheReadTokens ?? 0));
          const meta = [
            child.model,
            child.state,
            child.activity,
            toolCount > 0 ? `${toolCount} tool${toolCount === 1 ? '' : 's'}` : undefined,
            tokens,
            typeof child.elapsedMs === 'number' && child.elapsedMs > 0 ? formatDurationMs(child.elapsedMs) : undefined,
          ].filter(Boolean).join(' · ');
          const title = child.role && child.label && child.label.toLowerCase() !== child.role.toLowerCase() && child.label !== child.id
            ? `${child.role} · ${child.label}`
            : (child.label || child.role || child.id);
          return (
            <Row
              key={child.id}
              leading={<StatusDot tone={childSummaryTone(child.state)} />}
              title={title}
              meta={meta || undefined}
            />
          );
        })}
      </RowList>
    </DetailSection>
  );
}

export function RecentActivitySection({
  entries,
  title = 'Recent activity',
}: {
  readonly entries: readonly LiveActivityEntry[];
  readonly title?: string;
}) {
  if (entries.length === 0) return null;
  return (
    <DetailSection title={title}>
      <ol className="work-activity" aria-label={title}>
        {entries.map((entry, index) => (
          <li key={`${entry.at}-${index}`} className="work-activity__item">
            <span className="work-activity__time">{whenLabel(entry.at) || 'now'}</span>
            {entry.agentLabel && <span className="work-activity__agent">{entry.agentLabel}</span>}
            <span className="work-activity__text">{entry.text}</span>
          </li>
        ))}
      </ol>
    </DetailSection>
  );
}
