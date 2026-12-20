import { lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { FORBIDDEN_SYSTEM_PREFIXES, FORBIDDEN_SYSTEM_ROOTS } from '@goodvibes/sandbox';
import { resolveDefaultV3SourceDir } from './archive.ts';
import {
  importChannels,
  importSchedules,
  importWatchers,
  importWorkflows,
} from './importers/automation.ts';
import {
  importPermissionRules,
  importProjects,
  importSessions,
  importSettings,
} from './importers/core-state.ts';
import {
  importMemoryAndKnowledge,
  importNotes,
} from './importers/memory-knowledge.ts';
import {
  importBookmarks,
  importCalendarEvents,
  importOccasions,
  importOwnerProfile,
  importSkills,
  importTemplates,
} from './importers/personal-modules.ts';
import {
  collectActiveV4DataDirs,
  type ImportContext,
  isInsideGoodVibesVersionedDir,
  isPathEqualOrInside,
  isSafeContainedDir,
  isSafeContainedFile,
  isSensitiveHomeSubpath,
  MAX_IMPORT_JSON_OR_MD_BYTES,
  readBoundedContainedTextFile,
  resolvePathVariants,
  safeErrorSummary,
} from './importers/shared.ts';

export {
  archiveLegacyV3ToSubdir,
  resolveDefaultV3SourceDir,
  type ArchiveV3Options,
  type ArchiveV3Result,
} from './archive.ts';

export interface ImportV3Options {
  /** Source v3 directory (defaults to `~/.goodvibes/v3` if present, else `~/.goodvibes`). Read-only — NEVER mutated. */
  readonly sourceDir?: string | undefined;
  /** Target v4 EventSink (`~/.goodvibes/v4/goodvibes.db`). */
  readonly sink: EventSink;
  /** Active v4 data directory; importing from this path or any descendant of it is strictly refused. */
  readonly activeDataDir?: string | undefined;
}

export interface ImportV3Report {
  readonly sourceDir: string;
  readonly settingsImported: number;
  readonly projectsImported: number;
  readonly sessionsImported: number;
  readonly messagesImported: number;
  readonly memoriesImported: number;
  readonly calendarEventsImported: number;
  readonly permissionRulesImported: number;
  readonly knowledgeNodesImported: number;
  readonly knowledgeEdgesImported: number;
  readonly skillsImported: number;
  readonly templatesImported: number;
  readonly bookmarksImported: number;
  readonly schedulesImported: number;
  readonly workflowsImported: number;
  readonly occasionsImported: number;
  readonly watchersImported: number;
  readonly channelsImported: number;
  readonly ownerProfileImported: boolean;
  readonly warnings: readonly string[];
}

function emptyReport(sourceDir: string, warnings: readonly string[]): ImportV3Report {
  return {
    sourceDir,
    settingsImported: 0,
    projectsImported: 0,
    sessionsImported: 0,
    messagesImported: 0,
    memoriesImported: 0,
    calendarEventsImported: 0,
    permissionRulesImported: 0,
    knowledgeNodesImported: 0,
    knowledgeEdgesImported: 0,
    skillsImported: 0,
    templatesImported: 0,
    bookmarksImported: 0,
    schedulesImported: 0,
    workflowsImported: 0,
    occasionsImported: 0,
    watchersImported: 0,
    channelsImported: 0,
    ownerProfileImported: false,
    warnings,
  };
}

/**
 * Explicit, strictly read-only, one-way migrator from GoodVibes v3 (`~/.goodvibes/v3/` or legacy `~/.goodvibes/`)
 * into GoodVibes v4 (`~/.goodvibes/v4/goodvibes.db`).
 * Supports BOTH real v3 multi-tier disk layouts (`shared/workspace-registrations.json`,
 * `shared/permission-rules.json`, `shared/memory.sqlite` `memory_records` + knowledge graph,
 * `daemon/calendar/events.json` `{ version, events }`, `daemon/owner-profile.md`,
 * `skills/<name>/SKILL.md`, `templates/<name>.md`, `bookmarks/<name>.txt`, `daemon/schedules/jobs.json`,
 * `agent/routines/routines.json`, `daemon/occasions-state.json`, `shared/watchers.json`,
 * `agent/notes/notes.json`, `daemon/channels.json`, `companion-chat/sessions/*.jsonl`,
 * `tui/sessions/*.jsonl`, `agent/sessions/*.jsonl`) AND flat legacy fixture layouts.
 * NEVER modifies or deletes any file in the v3 directory.
 */
export function importFromV3(options: ImportV3Options): ImportV3Report {
  const sourceDir = options.sourceDir ?? resolveDefaultV3SourceDir();
  const warnings: string[] = [];
  const addWarning = (msg: string): void => {
    warnings.push(redactLocalText(msg));
  };

  let sourceStat: ReturnType<typeof lstatSync>;
  try {
    sourceStat = lstatSync(sourceDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return emptyReport(sourceDir, [redactLocalText(`v3 directory does not exist: ${sourceDir}`)]);
    }
    return emptyReport(sourceDir, [
      redactLocalText(`Could not access v3 directory "${sourceDir}": ${safeErrorSummary(err)}`),
    ]);
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`Refused symlinked or non-directory v3 sourceDir: "${sourceDir}"`);
  }

  let sourceDirReal: string;
  try {
    sourceDirReal = realpathSync(sourceDir);
  } catch (err) {
    return emptyReport(sourceDir, [
      redactLocalText(`Could not access v3 directory "${sourceDir}": ${safeErrorSummary(err)}`),
    ]);
  }
  const normSourceReal = sourceDirReal.length > 1 ? sourceDirReal.replace(/\/+$/, '') : sourceDirReal;
  const normSourceLex = resolve(sourceDir).length > 1 ? resolve(sourceDir).replace(/\/+$/, '') : resolve(sourceDir);
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  const activeV4Dirs = new Set<string>(collectActiveV4DataDirs(options.activeDataDir));
  const sinkDbFilename = typeof options.sink.db.filename === 'string' ? options.sink.db.filename.trim() : '';
  if (sinkDbFilename && sinkDbFilename !== ':memory:') {
    activeV4Dirs.add(dirname(resolve(sinkDbFilename)));
  }
  const activeV4Variants: string[] = [];
  for (const dir of activeV4Dirs) {
    for (const variant of resolvePathVariants(dir)) {
      if (!activeV4Variants.includes(variant)) activeV4Variants.push(variant);
    }
  }
  for (const candidate of [normSourceLex, normSourceReal]) {
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(candidate)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))
      || candidate === homeResolved
      || candidate === homeReal
      || candidate === tmpResolved
      || candidate === tmpReal
      || isSensitiveHomeSubpath(candidate)
    ) {
      throw new Error(`Refused unsafe v3 sourceDir: "${sourceDir}"`);
    }
    const gvVer = isInsideGoodVibesVersionedDir(candidate);
    if (gvVer.inside && !gvVer.isExactV3) {
      throw new Error(`Refused versioned GoodVibes directory as v3 sourceDir: "${sourceDir}"`);
    }
    for (const activeCand of activeV4Variants) {
      if (isPathEqualOrInside(activeCand, candidate)) {
        throw new Error(`Refused active GoodVibes v4 data directory as v3 sourceDir: "${sourceDir}"`);
      }
    }
  }

  const existingProjects = options.sink.listProjects();
  const ctx: ImportContext = {
    sourceDir,
    sourceDirReal,
    sink: options.sink,
    activeV4Variants,
    warnings,
    addWarning,
    safeFile: (fullPath: string): boolean => isSafeContainedFile(sourceDirReal, sourceDirReal, fullPath),
    safeDir: (fullPath: string): boolean => isSafeContainedDir(sourceDirReal, sourceDirReal, fullPath),
    readSafeText: (fullPath: string, maxBytes = MAX_IMPORT_JSON_OR_MD_BYTES): string =>
      readBoundedContainedTextFile(sourceDirReal, sourceDirReal, fullPath, maxBytes),
    resolveSrc: (...parts: string[]): string => join(sourceDirReal, ...parts),
    existingByPath: new Map(existingProjects.map((p) => [p.path, p.id])),
    existingById: new Map(existingProjects.map((p) => [p.id, p.path])),
    importedProjectIds: new Map<string, string>(),
    seenSessions: new Set<string>(),
  };

  // Warn explicitly if v3 encrypted secrets exist (never auto-decrypted across major versions)
  for (const rel of [join('daemon', 'secrets.enc'), join('shared', 'secrets.enc'), 'secrets.enc']) {
    if (ctx.safeFile(ctx.resolveSrc(rel))) {
      warnings.push(
        `Detected v3 encrypted secrets (${rel}); secrets are intentionally not auto-migrated across versions. Re-add API keys via "goodvibes secrets set <KEY>" or WebUI Settings.`,
      );
      break;
    }
  }

  const settingsImported = importSettings(ctx);
  const projectsImported = importProjects(ctx);
  const { sessionsImported, messagesImported } = importSessions(ctx);
  const { memoriesImported: sqliteMemories, knowledgeNodesImported, knowledgeEdgesImported } =
    importMemoryAndKnowledge(ctx);
  const calendarEventsImported = importCalendarEvents(ctx);
  const permissionRulesImported = importPermissionRules(ctx);
  const ownerProfileImported = importOwnerProfile(ctx);
  const skillsImported = importSkills(ctx);
  const templatesImported = importTemplates(ctx);
  const bookmarksImported = importBookmarks(ctx);
  const schedulesImported = importSchedules(ctx);
  const workflowsImported = importWorkflows(ctx);
  const occasionsImported = importOccasions(ctx);
  const watchersImported = importWatchers(ctx);
  const notesImported = importNotes(ctx);
  const channelsImported = importChannels(ctx);

  return {
    sourceDir,
    settingsImported,
    projectsImported,
    sessionsImported,
    messagesImported,
    memoriesImported: sqliteMemories + notesImported,
    calendarEventsImported,
    permissionRulesImported,
    knowledgeNodesImported,
    knowledgeEdgesImported,
    skillsImported,
    templatesImported,
    bookmarksImported,
    schedulesImported,
    workflowsImported,
    occasionsImported,
    watchersImported,
    channelsImported,
    ownerProfileImported,
    warnings: warnings.map((w) => redactLocalText(w)),
  };
}
