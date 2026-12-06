import { captureFileEffectRevision } from '../shared/file-effect-revision.js';
import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from '../../utils/atomic-json-store.js';
import { isNotebookFile } from '../../utils/notebook.js';
import { unifiedDiff, FileStateCache } from '../../state/file-cache.js';
import { announceWrites, recordPublishedEdit, verboseContent, type EditPublishEnv } from './publish.js';
import { logger } from '../../utils/logger.js';
import { resolveWritablePath } from '../../utils/path-safety.js';
import type { EditInput, JupyterNotebook, NotebookCell, NotebookOperation, NotebookOperationsInput, EditResult } from './types.js';
import {
  assertCapturedToolMutationCurrent,
  assertCapturedToolReadAccess,
  assertCapturedToolWriteRevision,
  captureCapturedToolWriteRevision,
  hasCapturedToolInvocation,
} from '../shared/captured-input-tools.js';
import { summarizeError } from '../../utils/error-display.js';

const VALID_CELL_TYPES: ReadonlySet<string> = new Set(['code', 'markdown', 'raw']);

function isValidNotebookSource(source: unknown): source is string | string[] {
  return typeof source === 'string'
    || (Array.isArray(source) && source.every((line) => typeof line === 'string'));
}

export function normalizeSource(source: string | string[]): string[] {
  if (Array.isArray(source)) return [...source];
  const lines = source.split('\n');
  return lines.map((line, i) => (i < lines.length - 1 ? line + '\n' : line));
}

export function validateNotebook(parsed: unknown): parsed is JupyterNotebook {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const nb = parsed as Record<string, unknown>;
  if (typeof nb['nbformat'] !== 'number') return false;
  if (!Array.isArray(nb['cells'])) return false;
  for (const cell of nb['cells'] as unknown[]) {
    if (!cell || typeof cell !== 'object') return false;
    const c = cell as Record<string, unknown>;
    if (!c['cell_type'] || typeof c['cell_type'] !== 'string') return false;
    if (c['source'] === undefined) return false;
  }
  return true;
}

export function resolveCellId(cells: NotebookCell[], cellId: string): number {
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]!;
    if (cell.id === cellId) return i;
    if (cell.metadata && (cell.metadata as Record<string, unknown>)['id'] === cellId) return i;
  }
  return -1;
}

export function generateCellId(existingCells?: NotebookCell[]): string {
  const existingIds = new Set(existingCells?.map((c) => c.id).filter(Boolean) ?? []);
  let id: string;
  do {
    id = randomUUID().replace(/-/g, '').slice(0, 8);
  } while (existingIds.has(id));
  return id;
}

export function readNotebookFile(
  resolvedPath: string,
  fileCache: FileStateCache,
): { notebook: JupyterNotebook; rawContent: string } | { error: string } {
  let rawContent: string;
  try {
    rawContent = readFileSync(resolvedPath, 'utf-8');
  } catch {
    return { error: `File not found or unreadable: '${resolvedPath}'` };
  }
  // Compared with the bytes just read, so the check and the edit see one instant.
  const stale = fileCache.staleWrite(resolvedPath, rawContent);
  if (stale !== null) return { error: stale };

  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (!validateNotebook(parsed)) {
      return { error: 'Not a valid Jupyter notebook: missing nbformat or cells array' };
    }
    return { notebook: parsed, rawContent };
  } catch (err) {
    return { error: `Failed to parse notebook JSON: ${summarizeError(err)}` };
  }
}

export function applyNotebookOperations(
  notebook: JupyterNotebook,
  operations: NotebookOperation[],
): { success: boolean; applied: number; summary: string; error?: string } {
  const needsCellIds = notebook.nbformat > 4 ||
    (notebook.nbformat === 4 && (notebook.nbformat_minor ?? 0) >= 5);

  // Numeric `cell` and `after` indices always name the notebook as it was before
  // this call. Resolving them against the live array would shift them by every
  // earlier insert or delete, wherever it happened, and hit the wrong cell.
  const original = [...notebook.cells];
  const liveIndex = (originalIndex: number): number => {
    const target = original[originalIndex];
    return target === undefined ? -1 : notebook.cells.indexOf(target);
  };
  let applied = 0;
  const summaryLines: string[] = [];

  for (const op of operations) {
    if (op.op === 'replace') {
      let idx: number;
      if (op.cell_id !== undefined) {
        idx = resolveCellId(notebook.cells, op.cell_id);
        if (idx === -1) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `replace: cell_id '${op.cell_id}' not found` };
        }
      } else if (op.cell !== undefined) {
        if (op.cell < 0 || op.cell >= original.length) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `replace: cell index ${op.cell} out of range (notebook has ${original.length} cells)` };
        }
        idx = liveIndex(op.cell);
        if (idx === -1) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `replace: cell index ${op.cell} was deleted by an earlier operation in this call` };
        }
      } else {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'replace: requires cell or cell_id' };
      }

      if (op.source === undefined) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'replace: source is required' };
      }
      if (!isValidNotebookSource(op.source)) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'replace: source must be a string or an array of strings' };
      }
      if (op.cell_type !== undefined && (typeof op.cell_type !== 'string' || !VALID_CELL_TYPES.has(op.cell_type))) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: `replace: invalid cell_type ${JSON.stringify(op.cell_type)} (must be 'code', 'markdown', or 'raw')` };
      }

      const cell = notebook.cells[idx]!;
      cell.source = normalizeSource(op.source);
      if (op.cell_type !== undefined && op.cell_type !== cell.cell_type) {
        cell.cell_type = op.cell_type;
        if (op.cell_type === 'code') {
          if (cell.execution_count === undefined) cell.execution_count = null;
          if (cell.outputs === undefined) cell.outputs = [];
        } else {
          delete cell.execution_count;
          delete cell.outputs;
        }
      }

      if (op.clear_outputs && cell.cell_type === 'code') {
        cell.outputs = [];
        cell.execution_count = null;
      }

      summaryLines.push(`  OK: replace cell[${idx}]`);
      applied++;
    } else if (op.op === 'insert') {
      if (op.source === undefined) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'insert: source is required' };
      }
      if (!isValidNotebookSource(op.source)) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'insert: source must be a string or an array of strings' };
      }
      if (op.cell_type === undefined) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'insert: cell_type is required' };
      }
      if (typeof op.cell_type !== 'string' || !VALID_CELL_TYPES.has(op.cell_type)) {
        return { success: false, applied, summary: summaryLines.join('\n'), error: `insert: invalid cell_type ${JSON.stringify(op.cell_type)} (must be 'code', 'markdown', or 'raw')` };
      }

      const newCell: NotebookCell = {
        cell_type: op.cell_type,
        source: normalizeSource(op.source),
        metadata: {},
      };
      if (op.cell_type === 'code') {
        newCell.execution_count = null;
        newCell.outputs = [];
      }
      if (needsCellIds) {
        newCell.id = generateCellId(notebook.cells);
      }

      let insertAt: number;
      if (op.cell_id !== undefined) {
        const refIdx = resolveCellId(notebook.cells, op.cell_id);
        if (refIdx === -1) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `insert: cell_id '${op.cell_id}' not found` };
        }
        insertAt = refIdx + 1;
      } else if (op.after !== undefined) {
        if (op.after === -1) {
          insertAt = 0;
        } else {
          if (op.after < -1 || op.after >= original.length) {
            return { success: false, applied, summary: summaryLines.join('\n'), error: `insert: after index ${op.after} out of bounds (-1 to ${original.length - 1})` };
          }
          const afterIdx = liveIndex(op.after);
          if (afterIdx === -1) {
            return { success: false, applied, summary: summaryLines.join('\n'), error: `insert: after index ${op.after} was deleted by an earlier operation in this call` };
          }
          insertAt = afterIdx + 1;
        }
      } else {
        insertAt = notebook.cells.length;
      }

      notebook.cells.splice(insertAt, 0, newCell);
      summaryLines.push(`  OK: insert cell at[${insertAt}]`);
      applied++;
    } else if (op.op === 'delete') {
      let idx: number;
      if (op.cell_id !== undefined) {
        idx = resolveCellId(notebook.cells, op.cell_id);
        if (idx === -1) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `delete: cell_id '${op.cell_id}' not found` };
        }
      } else if (op.cell !== undefined) {
        if (op.cell < 0 || op.cell >= original.length) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `delete: cell index ${op.cell} out of range (notebook has ${original.length} cells)` };
        }
        idx = liveIndex(op.cell);
        if (idx === -1) {
          return { success: false, applied, summary: summaryLines.join('\n'), error: `delete: cell index ${op.cell} was already deleted by an earlier operation in this call` };
        }
      } else {
        return { success: false, applied, summary: summaryLines.join('\n'), error: 'delete: requires cell or cell_id' };
      }

      notebook.cells.splice(idx, 1);
      summaryLines.push(`  OK: delete cell[${idx}]`);
      applied++;
    } else {
      const named = (op as { op?: unknown }).op;
      return { success: false, applied, summary: summaryLines.join('\n'), error: `unknown op ${JSON.stringify(named)}: use replace, insert or delete. Nothing was changed.` };
    }
  }

  return { success: true, applied, summary: summaryLines.join('\n') };
}

export function formatNotebookOutput(
  opsResult: { applied: number; summary: string },
  outputFormat: 'count_only' | 'minimal' | 'with_diff' | 'verbose',
  dryRun: boolean,
  rawContent: string,
  newContent: string,
  resolvedPath: string,
  diffContext: number,
): string {
  if (outputFormat === 'count_only') {
    return JSON.stringify({ applied: opsResult.applied, failed: 0, dry_run: dryRun });
  }
  if (outputFormat === 'minimal') {
    return `Notebook operations applied: ${opsResult.applied}, failed: 0${dryRun ? ' (dry run)' : ''}\n${opsResult.summary}`;
  }
  const diff = unifiedDiff(rawContent, newContent, resolvedPath, diffContext);
  const head = `Notebook operations applied: ${opsResult.applied}, failed: 0${dryRun ? ' (dry run)' : ''}\n${opsResult.summary}\n${diff}`;
  if (outputFormat !== 'verbose') return head;
  return `${head}\n=== ${resolvedPath} before ===\n${verboseContent(rawContent)}\n=== ${resolvedPath} after${dryRun ? ' (dry run, not written)' : ''} ===\n${verboseContent(newContent)}`;
}

export async function executeNotebookEdit(
  input: EditInput,
  env: EditPublishEnv & { fileCache: FileStateCache; cwd: string; authenticated?: boolean; assertCurrent?: () => void },
): Promise<{ success: boolean; output?: string; error?: string }> {
  const nbOps = input.notebook_operations!;
  const outputFormat = input.output?.format ?? 'minimal';
  const diffContext = input.output?.diff_context ?? 3;
  const dryRun = input.dry_run ?? false;

  if (!nbOps.path || typeof nbOps.path !== 'string') {
    return Promise.resolve({ success: false, error: 'notebook_operations.path is required and must be a string' });
  }
  if (!Array.isArray(nbOps.operations)) {
    return Promise.resolve({ success: false, error: 'notebook_operations.operations must be an array' });
  }

  let resolvedPath: string;
  try {
    resolvedPath = resolveWritablePath(nbOps.path, env.cwd);
  } catch (err) {
    return Promise.resolve({ success: false, error: `Path error: ${summarizeError(err)}` });
  }

  if (!isNotebookFile(resolvedPath)) {
    return Promise.resolve({ success: false, error: `notebook_operations requires a .ipynb file, got: ${nbOps.path}` });
  }

  await assertCapturedToolReadAccess(resolvedPath);
  const notebookRead = readNotebookFile(resolvedPath, env.fileCache);
  if ('error' in notebookRead) {
    return Promise.resolve({ success: false, error: notebookRead.error });
  }

  const notebook = notebookRead.notebook;
  const rawContent = notebookRead.rawContent;
  const rawBuffer = Buffer.from(rawContent);
  const revision = env.authenticated && !dryRun ? captureFileEffectRevision(resolvedPath, rawBuffer) : undefined;
  const capturedRevision = hasCapturedToolInvocation() && !dryRun ? captureCapturedToolWriteRevision(resolvedPath, rawBuffer) : undefined;
  const opsResult = applyNotebookOperations(notebook, nbOps.operations);
  if (!opsResult.success) {
    return Promise.resolve({ success: false, error: opsResult.error ?? '' });
  }

  const newContent = JSON.stringify(notebook, null, 1) + '\n';
  if (dryRun) {
    return Promise.resolve({ success: true, output: formatNotebookOutput(opsResult, outputFormat, true, rawContent, newContent, resolvedPath, diffContext) });
  }

  await assertCapturedToolReadAccess(resolvedPath);
  assertCapturedToolMutationCurrent(resolvedPath);
  try {
    let mode = 0o644;
    try { mode = statSync(resolvedPath).mode & 0o777; } catch { /* fall back to default mode */ }
    writeFileAtomic(resolvedPath, newContent, {
      mode,
      cleanupStaleTemps: false,
      assertCurrent: () => {
        env.assertCurrent?.();
        revision?.();
        if (capturedRevision) assertCapturedToolWriteRevision(resolvedPath, capturedRevision);
      },
    });
  } catch (err) {
    return Promise.resolve({ success: false, error: `Write failed for '${resolvedPath}': ${summarizeError(err)}` });
  }

  // The same publish step as a text edit: files epoch and import graph, undo, changed-files list.
  env.fileCache.update(resolvedPath, newContent);
  announceWrites([resolvedPath], new Map([[resolvedPath, newContent]]));
  recordPublishedEdit(env, resolvedPath, rawContent, newContent);

  return Promise.resolve({
    success: true,
    output: formatNotebookOutput(opsResult, outputFormat, false, rawContent, newContent, resolvedPath, diffContext),
  });
}
