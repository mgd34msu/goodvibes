import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';

export interface ImportV3Options {
  /** Source v3 directory (defaults to `~/.goodvibes`). Read-only — NEVER mutated. */
  readonly sourceDir?: string | undefined;
  /** Target v4 EventSink (`~/.goodvibes/next/goodvibes.db`). */
  readonly sink: EventSink;
}

export interface ImportV3Report {
  readonly sourceDir: string;
  readonly settingsImported: number;
  readonly projectsImported: number;
  readonly sessionsImported: number;
  readonly messagesImported: number;
  readonly warnings: readonly string[];
}

function readJsonSafe(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Explicit, strictly read-only, one-way migrator from GoodVibes v3 (`~/.goodvibes/`)
 * into GoodVibes v4 (`~/.goodvibes/next/goodvibes.db`). Never modifies or deletes
 * any file in the v3 directory.
 */
export function importFromV3(options: ImportV3Options): ImportV3Report {
  const sourceDir = options.sourceDir ?? join(homedir(), '.goodvibes');
  const warnings: string[] = [];
  let settingsImported = 0;
  let projectsImported = 0;
  let sessionsImported = 0;
  let messagesImported = 0;

  if (!existsSync(sourceDir)) {
    return {
      sourceDir,
      settingsImported: 0,
      projectsImported: 0,
      sessionsImported: 0,
      messagesImported: 0,
      warnings: [`v3 directory does not exist: ${sourceDir}`],
    };
  }

  // 1. Settings (settings.json or config.json) — recursively strip secret/credential keys at every nesting depth
  const SENSITIVE_SETTING_RE = /(?:secret|token|api[_-]?key|password|passwd|credential|auth|private[_-]?key)/i;
  const stripSensitiveRecursive = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(stripSensitiveRecursive);
    if (val && typeof val === 'object') {
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (SENSITIVE_SETTING_RE.test(k)) continue;
        clean[k] = stripSensitiveRecursive(v);
      }
      return clean;
    }
    return val;
  };
  for (const name of ['settings.json', 'config.json']) {
    const cfg = readJsonSafe(join(sourceDir, name));
    if (!cfg) continue;
    for (const [k, v] of Object.entries(cfg)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue; // Never copy secret blobs blindly
      options.sink.setSetting(`v3.${k}`, stripSensitiveRecursive(v));
      settingsImported += 1;
    }
  }

  // 2. Workspaces / projects (projects.json or workspaces.json)
  const existingByPath = new Map(options.sink.listProjects().map((p) => [p.path, p.id]));
  const importedProjectIds = new Map<string, string>();
  for (const name of ['projects.json', 'workspaces.json']) {
    const path = join(sourceDir, name);
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { projects?: unknown[] }).projects))
          ? (parsed as { projects: unknown[] }).projects
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rootPath = typeof r['rootPath'] === 'string' ? r['rootPath'] : typeof r['path'] === 'string' ? r['path'] : undefined;
        if (!rootPath) continue;
        const id = existingByPath.get(rootPath) ?? (typeof r['id'] === 'string' ? r['id'] : `proj_v3_${projectsImported + 1}`);
        const label = typeof r['name'] === 'string' ? r['name'] : basename(rootPath);
        const now = Date.now();
        options.sink.commit([{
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
        existingByPath.set(rootPath, id);
        importedProjectIds.set(rootPath, id);
        projectsImported += 1;
      }
    } catch (err) {
      warnings.push(`Could not parse ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Companion chat JSONL sessions (`chats/` or `sessions/`)
  for (const sub of ['chats', 'sessions']) {
    const dir = join(sourceDir, sub);
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const file of files) {
      const sessionId = `v3_${basename(file, '.jsonl')}`;
      const rawLines = readFileSync(join(dir, file), 'utf8').split('\n').filter((l) => l.trim());
      if (rawLines.length === 0) continue;
      let created = false;
      for (const line of rawLines) {
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          const role = row['role'] === 'user' || row['role'] === 'assistant' || row['role'] === 'system'
            ? row['role']
            : undefined;
          const content = typeof row['content'] === 'string' ? row['content'] : typeof row['text'] === 'string' ? row['text'] : undefined;
          if (!role || !content) continue;
          const now = Date.now();
          if (!created) {
            let firstProject = importedProjectIds.values().next().value;
            if (!firstProject) {
              firstProject = existingByPath.get(sourceDir) ?? 'proj_v3_default';
              options.sink.commit([{
                event: {
                  type: 'project.upserted',
                  project: { id: firstProject, name: 'Imported v3', path: sourceDir, createdAt: now, updatedAt: now },
                },
              }]);
              existingByPath.set(sourceDir, firstProject);
              importedProjectIds.set(sourceDir, firstProject);
            }
            options.sink.commit([{
              event: {
                type: 'session.created',
                session: {
                  id: sessionId,
                  projectId: firstProject,
                  title: `Imported: ${basename(file, '.jsonl')}`,
                  driverId: 'native',
                  status: 'idle',
                  activeTurnId: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            }]);
            sessionsImported += 1;
            created = true;
          }
          const createdAt = typeof row['createdAt'] === 'number' ? row['createdAt'] : now;
          options.sink.commit([{
            event: {
              type: 'message.upserted',
              message: {
                id: typeof row['id'] === 'string' ? row['id'] : `msg_${sessionId}_${messagesImported + 1}`,
                sessionId,
                role,
                content,
                deliveryState: 'sent',
                createdAt,
                updatedAt: createdAt,
              },
            },
          }]);
          messagesImported += 1;
        } catch {
          warnings.push(`Skipped malformed JSONL line in ${file}`);
        }
      }
    }
  }

  return {
    sourceDir,
    settingsImported,
    projectsImported,
    sessionsImported,
    messagesImported,
    warnings,
  };
}
