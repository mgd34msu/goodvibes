import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MOD_CHANNEL_PROFILES_DDL,
  MOD_SCHEDULES_DDL,
  MOD_WATCHERS_DDL,
  MOD_WORKFLOWS_DDL,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, isRestrictedHost } from '@goodvibes/sandbox';
import {
  deterministicId,
  extractBoundedArrayFromJson,
  type ImportContext,
  resolvePathVariants,
  safeErrorSummary,
  scrubWebhookAndBotUrls,
  validateImportedWorkspaceRoot,
} from './shared.ts';

const IMPORT_CRON_MAX_LENGTH = 128;
const IMPORT_CRON_MAX_LIST_PARTS = 64;
const IMPORT_CRON_MONTH_LENGTHS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const IMPORT_CRON_MONTH_ALIASES: Readonly<Record<string, string>> = {
  JAN: '1', FEB: '2', MAR: '3', APR: '4', MAY: '5', JUN: '6',
  JUL: '7', AUG: '8', SEP: '9', OCT: '10', NOV: '11', DEC: '12',
};
const IMPORT_CRON_DOW_ALIASES: Readonly<Record<string, string>> = {
  SUN: '0', MON: '1', TUE: '2', WED: '3', THU: '4', FRI: '5', SAT: '6',
};
const VALID_CHANNEL_KINDS = new Set(['telegram', 'slack', 'discord', 'webhook']);
const REQUIRES_HTTPS_CHANNEL_KINDS = new Set(['slack', 'discord', 'telegram']);

/** The modules add this column to their tables in a later stored data update than the shared table definition. */
function ensureProjectColumn(ctx: ImportContext, table: 'mod_watchers' | 'mod_workflows'): void {
  const cols = ctx.sink.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === 'project_id')) ctx.sink.db.exec(`ALTER TABLE ${table} ADD COLUMN project_id TEXT`);
}

function parseImportedCronField(token: string, min: number, max: number): Set<number> | 'any' | null {
  if (token === '*') return 'any';
  const parts = token.split(',');
  if (parts.length === 0 || parts.length > IMPORT_CRON_MAX_LIST_PARTS) return null;
  const values = new Set<number>();
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;
    if (part === '*') {
      for (let v = min; v <= max; v += 1) values.add(v);
      continue;
    }
    const [base, stepRaw, extraStep] = part.split('/');
    if (extraStep !== undefined || !base) return null;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;
    }
    let from: number;
    let to: number;
    if (base === '*') {
      from = min;
      to = max;
    } else if (stepRaw !== undefined && !base.includes('-')) {
      if (!/^\d+$/.test(base)) return null;
      from = Number(base);
      if (!Number.isInteger(from) || from < min || from > max) return null;
      to = max;
    } else {
      const [fromRaw, toRaw, extraRange] = base.split('-');
      if (extraRange !== undefined || !fromRaw || !/^\d+$/.test(fromRaw)) return null;
      from = Number(fromRaw);
      if (!Number.isInteger(from) || from < min || from > max) return null;
      if (toRaw === undefined) {
        to = from;
      } else {
        if (!/^\d+$/.test(toRaw)) return null;
        to = Number(toRaw);
        if (!Number.isInteger(to) || to < min || to > max) return null;
      }
      if (from > to) return null;
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values.size > 0 ? values : null;
}

/** Validate a standard 5-field POSIX cron expression (matching `mod-schedules` syntax & reachability). */
function isValidImportedCronExpression(source: string): boolean {
  const trimmed = source.trim();
  if (trimmed.length === 0 || trimmed.length > IMPORT_CRON_MAX_LENGTH) return false;
  const rawParts = trimmed.split(/\s+/);
  if (rawParts.length !== 5) return false;
  const normalized = rawParts.map((field, idx) => {
    const upper = field.trim().toUpperCase();
    if (idx === 3) {
      return upper.replace(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/g, (m) => IMPORT_CRON_MONTH_ALIASES[m] ?? m);
    }
    if (idx === 4) {
      const withUpperSun = upper.replace(/\b(MON|TUE|WED|THU|FRI|SAT|[1-6])-SUN\b/g, '$1-7');
      return withUpperSun.replace(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)\b/g, (m) => IMPORT_CRON_DOW_ALIASES[m] ?? m);
    }
    return upper;
  });
  const minute = parseImportedCronField(normalized[0]!, 0, 59);
  const hour = parseImportedCronField(normalized[1]!, 0, 23);
  const dom = parseImportedCronField(normalized[2]!, 1, 31);
  const month = parseImportedCronField(normalized[3]!, 1, 12);
  const dow = parseImportedCronField(normalized[4]!, 0, 7);
  if (!minute || !hour || !dom || !month || !dow) return false;
  if (dom !== 'any' && dow === 'any') {
    let firstDay = 31;
    for (let d = 1; d <= 31; d += 1) {
      if (dom.has(d)) { firstDay = d; break; }
    }
    let reachable = false;
    for (let m = 1; m <= 12; m += 1) {
      if (month !== 'any' && !month.has(m)) continue;
      if (firstDay <= IMPORT_CRON_MONTH_LENGTHS[m]!) {
        reachable = true;
        break;
      }
    }
    if (!reachable) return false;
  }
  return true;
}

/**
 * Validate and mask a URL channel target identically to `mod-channels`'s secret-storage contract:
 * - Enforces `https:` for `slack`, `discord`, and `telegram` (rejecting cleartext `http://`).
 * - Rejects embedded URL credentials and restricted/private/metadata hosts.
 * - Masks ALL path/query/hash credentials so zero plaintext webhook or bot secrets are persisted
 *   in SQLite and `mod-channels`'s `/\[REDACTED(?:_WEBHOOK)?\]/` missing-secret guard always fires.
 */
function sanitizeImportedChannelUrl(
  kind: string,
  rawUrl: string,
): { readonly ok: true; readonly maskedTarget: string } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid URL' };
  }
  if (REQUIRES_HTTPS_CHANNEL_KINDS.has(kind)) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: `${kind} URL targets must use https:// (got ${parsed.protocol})` };
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported channel URL protocol ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL with embedded credentials is not permitted' };
  }
  if (isRestrictedHost(parsed.hostname)) {
    return { ok: false, reason: `blocked restricted channel host "${parsed.hostname}"` };
  }
  const normalized = parsed.toString();
  if (/^https:\/\/hooks\.slack\.com\/services\//i.test(normalized)) {
    return { ok: true, maskedTarget: 'https://hooks.slack.com/services/[REDACTED_WEBHOOK]' };
  }
  const discordMatch = /^(https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)/i.exec(normalized);
  if (discordMatch) {
    return { ok: true, maskedTarget: `${discordMatch[1]!}[REDACTED_WEBHOOK]` };
  }
  const maskedSearch = parsed.search ? '?[REDACTED]' : '';
  return { ok: true, maskedTarget: `${parsed.origin}/[REDACTED]${maskedSearch}` };
}

export function importSchedules(ctx: ImportContext): number {
  let schedulesImported = 0;
  // 11. Schedules (`daemon/automation-jobs.json`, `daemon/schedules/jobs.json`, `schedules/jobs.json`, `jobs.json`)
  for (const rel of [
    join('daemon', 'automation-jobs.json'),
    join('daemon', 'schedules', 'jobs.json'),
    join('schedules', 'jobs.json'),
    'jobs.json',
  ]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['jobs', 'schedules', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_SCHEDULES_DDL);
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_schedules (id, name, cron, prompt, enabled, last_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txSchedulesImported = 0;
        const tx = ctx.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            const schedObj = r['schedule'] && typeof r['schedule'] === 'object' ? (r['schedule'] as Record<string, unknown>) : null;
            const cron = typeof r['cron'] === 'string'
              ? r['cron'].trim()
              : typeof r['schedule'] === 'string'
                ? r['schedule'].trim()
                : schedObj && typeof schedObj['expr'] === 'string'
                  ? schedObj['expr'].trim()
                  : '';
            const prompt = typeof r['prompt'] === 'string'
              ? r['prompt'].trim()
              : typeof r['command'] === 'string'
                ? r['command'].trim()
                : typeof r['task'] === 'string'
                  ? r['task'].trim()
                  : '';
            if (!name || !cron || !prompt) continue;
            const normalizedCron = cron.split(/\s+/).join(' ');
            const redactedCron = redactLocalText(normalizedCron);
            if (redactedCron !== normalizedCron || !isValidImportedCronExpression(normalizedCron)) {
              ctx.addWarning(redactLocalText(`Skipped schedule "${name}" from ${rel}: invalid 5-field cron expression "${redactedCron}".`));
              continue;
            }
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('sched', `${rel}:${idx}:${name}:${normalizedCron}`);
            const enabled = r['enabled'] === false ? 0 : 1;
            const res = insert.run(id, redactLocalText(name), redactedCron, redactLocalText(prompt), enabled, null, Date.now());
            if (res.changes > 0) txSchedulesImported += 1;
          }
        });
        tx();
        schedulesImported += txSchedulesImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return schedulesImported;
}

export function importWorkflows(ctx: ImportContext): number {
  let workflowsImported = 0;
  // 12. Workflows / Routines (`agent/routines/routines.json`, `daemon/workflows.json`) -> matches live `mod-workflows` schema
  for (const rel of [join('agent', 'routines', 'routines.json'), join('daemon', 'workflows.json'), 'workflows.json']) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['routines', 'workflows', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_WORKFLOWS_DDL);
        ensureProjectColumn(ctx, 'mod_workflows');
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_workflows (id, name, description, steps_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        );
        let txWorkflowsImported = 0;
        const tx = ctx.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            if (!name) continue;
            const desc = typeof r['description'] === 'string' ? r['description'] : '';
            const rawSteps = Array.isArray(r['steps'])
              ? r['steps']
              : typeof r['prompt'] === 'string'
                ? [{ id: 'step_1', name: 'Step 1', prompt: r['prompt'] }]
                : [];
            const normalizedSteps = rawSteps
              .map((st, sIdx) => {
                if (!st || typeof st !== 'object') return null;
                const sr = st as Record<string, unknown>;
                const prompt = typeof sr['prompt'] === 'string' ? sr['prompt'].trim() : '';
                if (!prompt) return null;
                const sid = typeof sr['id'] === 'string' && sr['id'].trim() ? sr['id'].trim() : `step_${sIdx + 1}`;
                const sname = typeof sr['name'] === 'string' && sr['name'].trim() ? sr['name'].trim() : `Step ${sIdx + 1}`;
                const dependsOn = Array.isArray(sr['dependsOn'])
                  ? sr['dependsOn'].filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
                  : undefined;
                return {
                  id: sid,
                  name: redactLocalText(sname),
                  prompt: redactLocalText(prompt),
                  ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
                };
              })
              .filter((s): s is NonNullable<typeof s> => s !== null);
            if (normalizedSteps.length === 0) continue;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('wf', `${rel}:${idx}:${name}`);
            const res = insert.run(id, redactLocalText(name), redactLocalText(desc), JSON.stringify(normalizedSteps), Date.now());
            if (res.changes > 0) txWorkflowsImported += 1;
          }
        });
        tx();
        workflowsImported += txWorkflowsImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return workflowsImported;
}

export function importWatchers(ctx: ImportContext): number {
  let watchersImported = 0;
  // 14. Watchers (`shared/watchers.json`, `daemon/watchers.json`, `watchers.json`) -> matches live `mod-watchers` schema
  for (const rel of [join('shared', 'watchers.json'), join('daemon', 'watchers.json'), 'watchers.json']) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['watchers', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_WATCHERS_DDL);
        ensureProjectColumn(ctx, 'mod_watchers');
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_watchers (id, workspace_root, path, label, last_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txWatchersImported = 0;
        const tx = ctx.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const rawTarget = typeof r['path'] === 'string' ? r['path'].trim() : typeof r['targetPath'] === 'string' ? r['targetPath'].trim() : '';
            if (!rawTarget || rawTarget.includes('\0')) continue;
            const explicitWsRoot = typeof r['workspaceRoot'] === 'string' && r['workspaceRoot'].trim()
              ? r['workspaceRoot'].trim()
              : undefined;
            let candidateWsRoot = explicitWsRoot;
            if (!candidateWsRoot) {
              if (isAbsolute(rawTarget)) {
                // Prefer the longest matching registered project root containing `rawTarget`.
                // NEVER fall back to `dirname(absTarget)` (prevents admitting `$HOME`, `~/.ssh`, `~/.aws`, or `tmpdir()`).
                const targetVariants = resolvePathVariants(rawTarget);
                let bestMatch = '';
                for (const projPath of ctx.existingByPath.keys()) {
                  const absProj = resolve(projPath);
                  for (const absTarget of targetVariants) {
                    const relFromProj = relative(absProj, absTarget);
                    if (
                      relFromProj
                      && relFromProj !== '..'
                      && !relFromProj.startsWith(`..${sep}`)
                      && !relFromProj.startsWith('../')
                      && !isAbsolute(relFromProj)
                      && absProj.length > bestMatch.length
                    ) {
                      bestMatch = absProj;
                    }
                  }
                }
                if (!bestMatch) {
                  ctx.addWarning(`Skipped watcher "${rawTarget}" in ${rel}: missing workspaceRoot and outside registered projects`);
                  continue;
                }
                candidateWsRoot = bestMatch;
              } else {
                // Relative watcher target without workspaceRoot: only bind to a project imported from this v3 source
                // (never silently attach to an unrelated pre-existing v4 project).
                const firstImportedProject = ctx.importedProjectIds.keys().next().value;
                if (!firstImportedProject) {
                  ctx.addWarning(`Skipped watcher "${rawTarget}" in ${rel}: missing workspaceRoot and no imported v3 project`);
                  continue;
                }
                candidateWsRoot = firstImportedProject;
              }
            }
            let safeWsRoot: string;
            let safeTarget: string;
            try {
              safeWsRoot = validateImportedWorkspaceRoot(
                candidateWsRoot,
                ctx.sourceDir,
                ctx.sourceDirReal,
                'watcher workspaceRoot',
                ctx.activeV4Variants,
              );
              safeTarget = assertWithinWorkspace(safeWsRoot, rawTarget);
            } catch (err) {
              ctx.addWarning(`Rejected unsafe watcher path "${rawTarget}" in ${rel}: ${safeErrorSummary(err)}`);
              continue;
            }
            const relTarget = relative(safeWsRoot, safeTarget);
            if (
              !relTarget
              || relTarget === '.'
              || relTarget === '..'
              || relTarget.startsWith(`..${sep}`)
              || relTarget.startsWith('../')
              || isAbsolute(relTarget)
            ) {
              ctx.addWarning(`Rejected escaping watcher path "${rawTarget}" outside workspace "${safeWsRoot}" in ${rel}`);
              continue;
            }
            const label = typeof r['label'] === 'string' && r['label'].trim()
              ? r['label'].trim()
              : typeof r['name'] === 'string' && r['name'].trim()
                ? r['name'].trim()
                : `Watch ${basename(relTarget)}`;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('watch', `${rel}:${idx}:${safeWsRoot}:${relTarget}`);
            const res = insert.run(id, safeWsRoot, relTarget, redactLocalText(label), null, Date.now());
            if (res.changes > 0) txWatchersImported += 1;
          }
        });
        tx();
        watchersImported += txWatchersImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return watchersImported;
}

export function importChannels(ctx: ImportContext): number {
  let channelsImported = 0;
  // 16. Channel profiles (`daemon/channel-profiles.json`, `daemon/channels.json`, `shared/channels.json`)
  for (const rel of [
    join('daemon', 'channel-profiles.json'),
    join('daemon', 'channels.json'),
    join('shared', 'channels.json'),
    'channels.json',
  ]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['bindings', 'channels', 'profiles', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_CHANNEL_PROFILES_DDL);
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_channel_profiles (id, kind, label, target, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txChannelsImported = 0;
        const txChannelWarnings: string[] = [];
        const tx = ctx.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const rawKind = (
              typeof r['kind'] === 'string'
                ? r['kind']
                : typeof r['surfaceKind'] === 'string'
                  ? r['surfaceKind']
                  : typeof r['type'] === 'string'
                    ? r['type']
                    : ''
            ).trim().toLowerCase();
            const label = typeof r['label'] === 'string'
              ? r['label'].trim()
              : typeof r['name'] === 'string'
                ? r['name'].trim()
                : typeof r['id'] === 'string'
                  ? r['id'].trim()
                  : '';
            const rawTarget = typeof r['target'] === 'string'
              ? r['target'].trim()
              : typeof r['channel'] === 'string'
                ? r['channel'].trim()
                : typeof r['chatId'] === 'string'
                  ? r['chatId'].trim()
                  : typeof r['webhookUrl'] === 'string'
                    ? r['webhookUrl'].trim()
                    : '';
            if (!VALID_CHANNEL_KINDS.has(rawKind) || !label || !rawTarget) continue;
            const safeLabel = redactLocalText(label);
            const looksLikeSchemeLessUrl =
              rawTarget.startsWith('//')
              || /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\//i.test(rawTarget);
            const isUrlTarget =
              rawKind === 'webhook'
              || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget)
              || looksLikeSchemeLessUrl;
            let safeTarget: string;
            let requiresSecretReregistration = false;
            if (isUrlTarget) {
              const normalizedUrl = rawTarget.startsWith('//')
                ? `https:${rawTarget}`
                : (!/^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget) && looksLikeSchemeLessUrl)
                  ? `https://${rawTarget}`
                  : rawTarget;
              const checked = sanitizeImportedChannelUrl(rawKind, normalizedUrl);
              if (!checked.ok) {
                ctx.addWarning(`Skipped v3 ${rawKind} channel "${safeLabel}" in ${rel}: ${checked.reason}`);
                continue;
              }
              safeTarget = checked.maskedTarget;
              requiresSecretReregistration = true;
            } else {
              safeTarget = redactLocalText(scrubWebhookAndBotUrls(rawTarget));
              if (safeTarget !== rawTarget || /\[REDACTED(?:_[A-Z]+)*\]/.test(safeTarget)) {
                requiresSecretReregistration = true;
              }
            }
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('ch', `${rel}:${idx}:${rawKind}:${safeLabel}:${safeTarget}`);
            const enabled = requiresSecretReregistration || r['enabled'] === false ? 0 : 1;
            const res = insert.run(id, rawKind, safeLabel, safeTarget, enabled, Date.now());
            if (res.changes > 0) {
              txChannelsImported += 1;
              if (requiresSecretReregistration) {
                txChannelWarnings.push(
                  `Imported v3 ${rawKind} channel "${safeLabel}" disabled with a masked target; re-register its secret target via "channels.upsert".`,
                );
              }
            }
          }
        });
        tx();
        channelsImported += txChannelsImported;
        for (const w of txChannelWarnings) {
          ctx.addWarning(w);
        }
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return channelsImported;
}
