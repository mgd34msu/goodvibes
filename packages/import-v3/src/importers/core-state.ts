import { readdirSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  deterministicId,
  extractBoundedArrayFromJson,
  type ImportContext,
  MAX_IMPORT_DIR_ENTRIES,
  MAX_IMPORT_JSONL_BYTES,
  MAX_IMPORT_JSONL_LINES,
  readJsonRecordSafe,
  safeErrorSummary,
  scrubWebhookAndBotUrls,
  validateImportedWorkspaceRoot,
} from './shared.ts';

const SENSITIVE_SETTING_RE = /(?:secret|token|api[_-]?key|access[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|private[_-]?key|key$|password|passwd|passphrase|credential|auth|cookie|bearer|jwt|oauth|webhook(?:[_-]?url)?|cvv|cvc|pan$|card[_-]?number|ssn|pin$)/i;

const PERMISSION_MODE_STRICTNESS: Readonly<Record<string, number>> = {
  plan: 5,
  ask: 4,
  'jev-decides': 3,
  'just-vibes': 2,
  yolo: 1,
};
const DEFAULT_V4_PERMISSION_MODE_STRICTNESS = PERMISSION_MODE_STRICTNESS['jev-decides']!;

function normalizeV3PermissionMode(raw: string): string | undefined {
  const m = raw.trim().toLowerCase();
  if (m === 'ask-me' || m === 'ask') return 'ask';
  if (m === 'auto' || m === 'just-vibes') return 'just-vibes';
  if (m === 'jev-decides' || m === 'plan' || m === 'yolo') return m;
  return undefined;
}

function stripSensitiveSettingKeys(val: unknown, depth = 0): unknown {
  if (depth > 32) return '[REDACTED_DEPTH_LIMIT]';
  if (typeof val === 'string') return redactLocalText(scrubWebhookAndBotUrls(val));
  if (Array.isArray(val)) return val.map((item) => stripSensitiveSettingKeys(item, depth + 1));
  if (val && typeof val === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      clean[k] = stripSensitiveSettingKeys(v, depth + 1);
    }
    return clean;
  }
  return val;
}

function sanitizeSettingValue(val: unknown): unknown {
  return redactValue(stripSensitiveSettingKeys(val), 'local');
}

export function importSettings(ctx: ImportContext): number {
  let settingsImported = 0;
  // 1. Settings across real v3 tiers AND flat settings.json/config.json — map known v4 keys cleanly
  //    Idempotent, atomic, & fail-safe: compute merged `v3.*`, `permissions.mode`, and theme values
  //    across ALL v3 settings files in memory before committing in a single SQLite transaction so
  //    interrupted retries can NEVER corrupt `permissions.mode` precedence, never clobber existing v4
  //    settings, and never downgrade default (`jev-decides`) or stricter v4 modes.
  const existingV4PermMode = ctx.sink.getSetting<string | undefined>('permissions.mode', undefined);
  const hadV4PermMode = existingV4PermMode !== undefined;
  let currentPermMode = existingV4PermMode;
  let pendingPermMode: string | undefined;
  const hadUiTheme = ctx.sink.getSetting<string | undefined>('ui.theme', undefined) !== undefined;
  const hadDisplayTheme = ctx.sink.getSetting<string | undefined>('display.theme', undefined) !== undefined;
  let pendingUiTheme: string | undefined;
  let pendingDisplayTheme: string | undefined;
  const pendingV3Settings = new Map<string, unknown>();
  const settingPaths = [
    'settings.json',
    'config.json',
    join('shared', 'settings.json'),
    join('daemon', 'settings.json'),
    join('tui', 'settings.json'),
    join('agent', 'settings.json'),
  ];
  for (const rel of settingPaths) {
    const cfg = readJsonRecordSafe(ctx.sourceDirReal, ctx.sourceDirReal, ctx.resolveSrc(rel));
    if (!cfg) continue;
    for (const [k, v] of Object.entries(cfg)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      const safeVal = sanitizeSettingValue(v);
      const v3Key = `v3.${k}`;
      if (!pendingV3Settings.has(v3Key) && ctx.sink.getSetting<unknown>(v3Key, undefined) === undefined) {
        pendingV3Settings.set(v3Key, safeVal);
      }
      if (k === 'permissions' && safeVal && typeof safeVal === 'object') {
        const rawMode = (safeVal as Record<string, unknown>)['mode'];
        if (typeof rawMode === 'string') {
          const normalized = normalizeV3PermissionMode(rawMode);
          if (normalized) {
            const baselineStrictness = currentPermMode
              ? (PERMISSION_MODE_STRICTNESS[currentPermMode] ?? DEFAULT_V4_PERMISSION_MODE_STRICTNESS)
              : DEFAULT_V4_PERMISSION_MODE_STRICTNESS;
            const nextStrictness = PERMISSION_MODE_STRICTNESS[normalized] ?? 0;
            if (!hadV4PermMode && nextStrictness >= DEFAULT_V4_PERMISSION_MODE_STRICTNESS && (currentPermMode === undefined || nextStrictness > baselineStrictness)) {
              pendingPermMode = normalized;
              currentPermMode = normalized;
            } else if (currentPermMode !== normalized) {
              ctx.addWarning(
                `Preserved ${currentPermMode ? `existing permissions.mode "${currentPermMode}"` : 'default permissions.mode "jev-decides"'} instead of downgrading to v3 mode "${normalized}" from ${rel}.`,
              );
            }
          }
        }
      }
      if (k === 'theme' && typeof safeVal === 'string') {
        if (!hadUiTheme) pendingUiTheme = safeVal;
        if (!hadDisplayTheme) pendingDisplayTheme = safeVal;
      }
      if (k === 'display' && safeVal && typeof safeVal === 'object') {
        const dTheme = (safeVal as Record<string, unknown>)['theme'];
        if (typeof dTheme === 'string') {
          if (!hadUiTheme) pendingUiTheme = dTheme;
          if (!hadDisplayTheme) pendingDisplayTheme = dTheme;
        }
      }
    }
  }
  if (
    pendingV3Settings.size > 0
    || pendingPermMode !== undefined
    || pendingUiTheme !== undefined
    || pendingDisplayTheme !== undefined
  ) {
    let txSettingsImported = 0;
    const commitSettingsTx = ctx.sink.db.transaction(() => {
      for (const [v3Key, safeVal] of pendingV3Settings) {
        ctx.sink.setSetting(v3Key, safeVal);
        txSettingsImported += 1;
      }
      if (pendingPermMode !== undefined) {
        ctx.sink.setSetting('permissions.mode', pendingPermMode);
      }
      if (pendingUiTheme !== undefined) {
        ctx.sink.setSetting('ui.theme', pendingUiTheme);
      }
      if (pendingDisplayTheme !== undefined) {
        ctx.sink.setSetting('display.theme', pendingDisplayTheme);
      }
    });
    commitSettingsTx();
    settingsImported += txSettingsImported;
  }
  return settingsImported;
}

export function importProjects(ctx: ImportContext): number {
  let projectsImported = 0;
  // 2. Workspaces / projects (includes real v3 `shared/workspace-registrations.json`)
  const projectPaths = [
    'projects.json',
    'workspaces.json',
    join('shared', 'workspace-registrations.json'),
    join('shared', 'workspaces.json'),
    join('shared', 'projects.json'),
    join('daemon', 'workspaces.json'),
  ];
  for (const rel of projectPaths) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const parsed = JSON.parse(ctx.readSafeText(full)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['registrations', 'workspaces', 'projects'], rel, ctx.addWarning);
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rawRootPath = typeof r['rootPath'] === 'string'
          ? r['rootPath']
          : typeof r['path'] === 'string'
            ? r['path']
            : typeof r['cwd'] === 'string'
              ? r['cwd']
              : undefined;
        if (!rawRootPath) continue;
        let rootPath: string;
        try {
          rootPath = validateImportedWorkspaceRoot(
            rawRootPath,
            ctx.sourceDir,
            ctx.sourceDirReal,
            'imported project root',
            ctx.activeV4Variants,
          );
        } catch (err) {
          ctx.addWarning(
            `Skipped unsafe v3 project root "${rawRootPath}" in ${rel}: ${safeErrorSummary(err)}`,
          );
          continue;
        }
        const existingProjectId = ctx.existingByPath.get(rootPath) ?? ctx.existingByPath.get(rawRootPath);
        if (existingProjectId !== undefined) {
          // Idempotent: never overwrite existing v4 project metadata on re-import
          ctx.importedProjectIds.set(rootPath, existingProjectId);
          continue;
        }
        const rawId = typeof r['id'] === 'string' && r['id'].trim() ? r['id'].trim() : undefined;
        let id = rawId ?? deterministicId('proj', rootPath);
        // Never allow an imported v3 project to collide with and overwrite an existing v4 project ID
        // (which would overwrite its path/metadata and mutate `allowedWorkspaceRoots`).
        if (ctx.existingById.has(id)) {
          const namespaced = rawId
            ? (rawId.startsWith('v3_') ? deterministicId('proj', `${rawId}:${rootPath}`) : `v3_${rawId}`)
            : deterministicId('proj', `${id}:${rootPath}`);
          id = ctx.existingById.has(namespaced) ? deterministicId('proj', `${id}:${rootPath}`) : namespaced;
        }
        if (ctx.existingById.has(id)) {
          ctx.addWarning(`Skipped v3 project "${rootPath}" in ${rel}: colliding project id`);
          continue;
        }
        const label = typeof r['name'] === 'string'
          ? redactLocalText(r['name'])
          : typeof r['label'] === 'string'
            ? redactLocalText(r['label'])
            : basename(rootPath);
        const now = Date.now();
        ctx.sink.commit([{
          event: {
            type: 'project.upserted',
            project: {
              id,
              name: label,
              path: rootPath,
              createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : now,
              updatedAt: now,
            },
          },
        }]);
        ctx.existingByPath.set(rootPath, id);
        ctx.existingById.set(id, rootPath);
        ctx.importedProjectIds.set(rootPath, id);
        projectsImported += 1;
      }
    } catch (err) {
      ctx.addWarning(`Could not parse ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return projectsImported;
}

export function importSessions(ctx: ImportContext): { readonly sessionsImported: number; readonly messagesImported: number } {
  let sessionsImported = 0;
  let messagesImported = 0;
  // 3. Sessions & Companion Chats (namespaces explicit IDs per-session & deduplicates append-only edits)
  const chatDirs = [
    'chats',
    'sessions',
    join('companion-chat', 'sessions'),
    join('tui', 'sessions'),
    join('agent', 'sessions'),
  ];
  let warnedPlaceholderDefaultProject = false;
  for (const sub of chatDirs) {
    const dir = ctx.resolveSrc(sub);
    if (!ctx.safeDir(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {
      continue;
    }
    if (files.length > MAX_IMPORT_DIR_ENTRIES) {
      ctx.warnings.push(`Truncated session listing in ${sub} at ${MAX_IMPORT_DIR_ENTRIES} files`);
      files = files.slice(0, MAX_IMPORT_DIR_ENTRIES);
    }
    const surfaceTag = sub.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
    for (const file of files) {
      const fullChat = join(dir, file);
      if (!ctx.safeFile(fullChat)) continue;
      const stem = basename(file, '.jsonl');
      let sessionId = `v3_${stem}`;
      if (ctx.seenSessions.has(sessionId)) {
        sessionId = `v3_${surfaceTag}_${stem}`;
      }
      if (ctx.seenSessions.has(sessionId)) continue;
      const meta = readJsonRecordSafe(ctx.sourceDirReal, ctx.sourceDirReal, join(dir, `${stem}.meta.json`));
      const metaTitle = typeof meta?.['title'] === 'string' ? redactLocalText(meta['title']) : `Imported: ${stem}`;
      let rawChatContent: string;
      try {
        rawChatContent = ctx.readSafeText(fullChat, MAX_IMPORT_JSONL_BYTES);
      } catch (err) {
        ctx.addWarning(`Could not read ${join(sub, file)}: ${safeErrorSummary(err)}`);
        continue;
      }
      let rawLines = rawChatContent.split('\n').filter((l) => l.trim());
      if (rawLines.length === 0) continue;
      if (rawLines.length > MAX_IMPORT_JSONL_LINES) {
        ctx.warnings.push(`Truncated ${join(sub, file)} at ${MAX_IMPORT_JSONL_LINES} JSONL lines`);
        rawLines = rawLines.slice(0, MAX_IMPORT_JSONL_LINES);
      }

      const dedupedMessages = new Map<string, {
        readonly id: string;
        readonly role: 'user' | 'assistant' | 'system';
        readonly content: string;
        readonly createdAt: number;
      }>();
      let seqIdx = 0;
      for (const line of rawLines) {
        try {
          const parsedRow = JSON.parse(line) as Record<string, unknown>;
          const row = (parsedRow['m'] && typeof parsedRow['m'] === 'object' ? parsedRow['m'] : parsedRow) as Record<string, unknown>;
          const role = row['role'] === 'user' || row['role'] === 'assistant' || row['role'] === 'system'
            ? row['role']
            : undefined;
          const rawContent = typeof row['content'] === 'string' ? row['content'] : typeof row['text'] === 'string' ? row['text'] : undefined;
          if (!role || !rawContent) continue;
          seqIdx += 1;
          // Derive collision-free per-session message IDs via null-delimited hash so underscore-bearing
          // session stems (`foo` vs `foo_bar`) and message IDs (`bar_1` vs `1`) can NEVER collide.
          const rawMsgId = typeof row['id'] === 'string' && row['id'].trim() ? row['id'].trim() : undefined;
          const msgId = rawMsgId !== undefined
            ? deterministicId('msg', `${sessionId}\0id\0${rawMsgId}`)
            : deterministicId('msg', `${sessionId}\0seq\0${seqIdx}`);
          const createdAt = typeof row['createdAt'] === 'number'
            ? row['createdAt']
            : typeof parsedRow['ts'] === 'number'
              ? parsedRow['ts']
              : Date.now();
          dedupedMessages.set(msgId, {
            id: msgId,
            role,
            content: redactLocalText(rawContent),
            createdAt,
          });
        } catch {
          ctx.warnings.push(`Skipped malformed JSONL line in ${file}`);
        }
      }
      if (dedupedMessages.size === 0) continue;

      const now = Date.now();
      let firstProject = ctx.importedProjectIds.values().next().value;
      if (!firstProject) {
        // Never register `sourceDir` (e.g. `~/.goodvibes` or `~/.goodvibes/v3`) as a v4 project
        // workspace, as `sink.listProjects()` feeds non-admin workspace containment. Attach
        // orphaned v3 sessions to the logical placeholder ID without upserting a project row.
        firstProject = 'proj_v3_default';
        if (!warnedPlaceholderDefaultProject) {
          warnedPlaceholderDefaultProject = true;
          ctx.warnings.push(
            'Imported v3 sessions without a valid workspace registration were attached to placeholder projectId "proj_v3_default" without registering the v3 state directory as a workspace.',
          );
        }
      }

      const existingSession = ctx.sink.getSession(sessionId);
      const sessionEvents: Array<Parameters<EventSink['commit']>[0][number]> = [];
      let createdNewSession = false;
      if (!existingSession) {
        sessionEvents.push({
          event: {
            type: 'session.created',
            session: {
              id: sessionId,
              projectId: firstProject,
              title: metaTitle,
              driverId: 'native',
              status: 'idle',
              activeTurnId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        createdNewSession = true;
      }
      ctx.seenSessions.add(sessionId);

      const existingMsgIds = new Set<string>(
        ctx.sink.db.query<{ id: string }, [string]>('SELECT id FROM messages WHERE session_id = ?')
          .all(sessionId)
          .map((r) => r.id),
      );
      let newMessagesForSession = 0;
      for (const msg of dedupedMessages.values()) {
        if (existingMsgIds.has(msg.id)) continue;
        sessionEvents.push({
          event: {
            type: 'message.upserted',
            message: {
              id: msg.id,
              sessionId,
              role: msg.role,
              content: msg.content,
              deliveryState: 'sent',
              createdAt: msg.createdAt,
              updatedAt: msg.createdAt,
            },
          },
        });
        existingMsgIds.add(msg.id);
        newMessagesForSession += 1;
      }
      if (sessionEvents.length > 0) {
        ctx.sink.commit(sessionEvents);
        if (createdNewSession) sessionsImported += 1;
        messagesImported += newMessagesForSession;
      }
    }
  }
  return { sessionsImported, messagesImported };
}

export function importPermissionRules(ctx: ImportContext): number {
  let permissionRulesImported = 0;
  // 6. Durable Permission Rules (`shared/permission-rules.json`, `tui/permission-rules.json`, `agent/permission-rules.json`)
  const existingRuleIds = new Set(ctx.sink.listPermissionRules().map((r) => r.id));
  for (const rel of [
    join('shared', 'permission-rules.json'),
    join('tui', 'permission-rules.json'),
    join('agent', 'permission-rules.json'),
    'permission-rules.json',
  ]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const parsed = JSON.parse(ctx.readSafeText(full)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['rules', 'items'], rel, ctx.addWarning);
      const pendingRuleIds = new Set<string>();
      let txPermissionRulesImported = 0;
      const tx = ctx.sink.db.transaction(() => {
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const rawToolName = typeof r['toolName'] === 'string' ? r['toolName'] : typeof r['tool'] === 'string' ? r['tool'] : undefined;
          const toolName = rawToolName?.trim();
          const action = r['action'] === 'allow' || r['action'] === 'deny'
            ? r['action']
            : r['decision'] === 'allow' || r['decision'] === 'deny'
              ? r['decision']
              : undefined;
          if (!toolName || !action) continue;
          // Reject wildcard tool names on `'allow'` rules so imported v3 rules can never install
          // a broad catch-all auto-allow bypass across v4 tools.
          if (action === 'allow' && (toolName === '*' || toolName.includes('*'))) {
            ctx.addWarning(`Skipped overly broad wildcard v3 allow permission rule for "${toolName}" in ${rel}`);
            continue;
          }
          if (typeof r['scope'] !== 'string' || !r['scope'].trim()) {
            ctx.addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: missing scope`);
            continue;
          }
          const rawScope = r['scope'].trim().toLowerCase();
          let scope: 'workspace' | 'session' | 'always';
          if (rawScope === 'workspace' || rawScope === 'project') {
            scope = 'workspace';
          } else if (rawScope === 'session') {
            scope = 'session';
          } else if (rawScope === 'always') {
            scope = 'always';
          } else {
            // Never escalate ephemeral (`once`, `turn`, `request`) or unrecognized scopes to global `'always'`.
            ctx.addWarning(`Skipped non-durable or unsupported v3 permission rule scope "${r['scope']}" for "${toolName}" in ${rel}`);
            continue;
          }

          const rawWorkspaceRoot =
            typeof r['workspaceRoot'] === 'string' && r['workspaceRoot'].trim()
              ? r['workspaceRoot'].trim()
              : typeof r['projectRoot'] === 'string' && r['projectRoot'].trim()
                ? r['projectRoot'].trim()
                : typeof r['projectPath'] === 'string' && r['projectPath'].trim()
                  ? r['projectPath'].trim()
                  : rawScope === 'project' && typeof r['path'] === 'string' && r['path'].trim()
                    ? r['path'].trim()
                    : undefined;

          let workspaceRoot: string | undefined;
          if (rawWorkspaceRoot !== undefined) {
            if (action === 'allow') {
              try {
                workspaceRoot = validateImportedWorkspaceRoot(
                  rawWorkspaceRoot,
                  ctx.sourceDir,
                  ctx.sourceDirReal,
                  'permission rule workspaceRoot',
                  ctx.activeV4Variants,
                );
              } catch (err) {
                ctx.addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe workspaceRoot "${rawWorkspaceRoot}" (${safeErrorSummary(err)})`,
                );
                continue;
              }
            } else {
              if (
                rawWorkspaceRoot.includes('\0')
                || /[\x00-\x1f\x7f]/.test(rawWorkspaceRoot)
                || !isAbsolute(rawWorkspaceRoot)
                || rawWorkspaceRoot.startsWith('~')
                || rawWorkspaceRoot.includes('$HOME')
                || rawWorkspaceRoot.split(/[\\/]+/).includes('..')
              ) {
                ctx.addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe workspaceRoot "${rawWorkspaceRoot}"`,
                );
                continue;
              }
              const normWs = resolve(rawWorkspaceRoot);
              workspaceRoot = normWs.length > 1 ? normWs.replace(/\/+$/, '') : normWs;
            }
          }
          if (scope === 'workspace' && workspaceRoot === undefined) {
            ctx.addWarning(`Skipped ${rawScope}-scoped v3 permission rule for "${toolName}" in ${rel}: missing workspaceRoot`);
            continue;
          }

          const rawSessionId = typeof r['sessionId'] === 'string' && r['sessionId'].trim()
            ? r['sessionId'].trim()
            : undefined;
          if (scope === 'session' && rawSessionId === undefined) {
            ctx.addWarning(`Skipped session-scoped v3 permission rule for "${toolName}" in ${rel}: missing sessionId`);
            continue;
          }
          // Always normalize imported session IDs to the `v3_` namespace and require session-scoped
          // rules to bind only to an actually imported v3 session (never a live v4 session ID).
          let sessionId: string | undefined;
          if (rawSessionId !== undefined) {
            const normalizedSessionId = rawSessionId.startsWith('v3_') ? rawSessionId : `v3_${rawSessionId}`;
            if (
              scope === 'session'
              && !ctx.seenSessions.has(normalizedSessionId)
              && !ctx.sink.getSession(normalizedSessionId)
            ) {
              ctx.addWarning(
                `Skipped session-scoped v3 permission rule for "${toolName}" in ${rel}: session "${rawSessionId}" was not imported`,
              );
              continue;
            }
            sessionId = normalizedSessionId;
          }

          const commandPrefix = typeof r['commandPrefix'] === 'string' && r['commandPrefix'].trim()
            ? redactLocalText(r['commandPrefix'])
            : undefined;
          const rawPathPrefix = typeof r['pathPrefix'] === 'string' && r['pathPrefix'].trim()
            ? r['pathPrefix'].trim()
            : undefined;
          let pathPrefix: string | undefined;
          if (rawPathPrefix !== undefined) {
            if (
              rawPathPrefix.includes('\0')
              || /[\x00-\x1f\x7f]/.test(rawPathPrefix)
              || rawPathPrefix.startsWith('~')
              || rawPathPrefix.includes('$HOME')
              || rawPathPrefix.split(/[\\/]+/).includes('..')
            ) {
              ctx.addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe pathPrefix`);
              continue;
            }
            if (action === 'allow') {
              try {
                pathPrefix = validateImportedWorkspaceRoot(
                  rawPathPrefix,
                  ctx.sourceDir,
                  ctx.sourceDirReal,
                  'permission rule pathPrefix',
                  ctx.activeV4Variants,
                );
              } catch (err) {
                ctx.addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe pathPrefix (${safeErrorSummary(err)})`,
                );
                continue;
              }
            } else if (isAbsolute(rawPathPrefix)) {
              const normAbs = resolve(rawPathPrefix);
              pathPrefix = normAbs.length > 1 ? normAbs.replace(/\/+$/, '') : normAbs;
            } else {
              // Preserve clean workspace-relative deny prefixes (e.g. `secrets/`, `./private/keys`)
              const normRel = rawPathPrefix
                .replace(/\\/g, '/')
                .replace(/^(?:\.\/)+/, '')
                .replace(/\/+$/, '');
              if (!normRel || normRel === '.') {
                ctx.addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: empty relative pathPrefix`);
                continue;
              }
              pathPrefix = normRel;
            }
          }
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId(
                'rule',
                `${rel}:${idx}:${scope}:${sessionId ?? ''}:${workspaceRoot ?? ''}:${toolName}:${action}:${commandPrefix ?? ''}:${pathPrefix ?? ''}`,
              );
          if (existingRuleIds.has(id) || pendingRuleIds.has(id)) continue;
          ctx.sink.savePermissionRule({
            id,
            scope,
            toolName,
            action,
            ...(sessionId ? { sessionId } : {}),
            ...(workspaceRoot ? { workspaceRoot } : {}),
            ...(commandPrefix ? { commandPrefix } : {}),
            ...(pathPrefix ? { pathPrefix } : {}),
            createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : Date.now(),
          });
          pendingRuleIds.add(id);
          txPermissionRulesImported += 1;
        }
      });
      tx();
      for (const id of pendingRuleIds) {
        existingRuleIds.add(id);
      }
      permissionRulesImported += txPermissionRulesImported;
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return permissionRulesImported;
}
