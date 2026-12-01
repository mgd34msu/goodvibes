import { isDeepStrictEqual } from 'node:util';
import type { JsonValue } from '@goodvibes/judgment';

type JsonObject = { [key: string]: JsonValue };
const object = (value: JsonValue | undefined): value is JsonObject => value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);

/** Structural compression only: every field, value, row and ordering survives. */
function observationTable(value: JsonValue | undefined, splitPaths = false): JsonValue | undefined {
  if (!Array.isArray(value) || value.length < 2 || !value.every(object)) return value;
  const common = Object.keys(value[0]!).filter(key => value.every(row => Object.hasOwn(row, key)));
  const shared = Object.fromEntries(common.filter(key => value.every(row => isDeepStrictEqual(row[key], value[0]![key])))
    .map(key => [key, value[0]![key]!]));
  const columns = common.filter(key => !Object.hasOwn(shared, key));
  const directories: string[] = [], directoryIds = new Map<string, number>();
  const pathParts = (path: JsonValue): JsonValue => {
    if (typeof path !== 'string') return path;
    const slash = path.lastIndexOf('/'), directory = path.slice(0, slash + 1);
    let id = directoryIds.get(directory);
    if (id === undefined) { id = directories.length; directories.push(directory); directoryIds.set(directory, id); }
    return [id, path.slice(slash + 1)];
  };
  const encodePaths = splitPaths && columns.includes('path') && value.every(row => typeof row['path'] === 'string');
  const rows = value.map(row => {
    const fields = columns.map(key => encodePaths && key === 'path' ? pathParts(row[key]!) : row[key]!);
    const additional = Object.fromEntries(Object.entries(row).filter(([key]) => !common.includes(key)));
    return Object.keys(additional).length ? [...fields, additional] : fields;
  });
  const table = { representation: 'lossless-observation-table', shared, columns: [...columns, 'additionalFields'], rows,
    ...(encodePaths ? { pathDirectories: directories } : {}),
    meaning: 'Expand each row in its original order: start with shared, assign the named columns, then merge additionalFields if present. An absent trailing additionalFields column means no extra fields; null is an actual value. When pathDirectories is supplied, each path cell is [directoryIndex, basename]; concatenate that exact directory string and basename. No field, path, observation or assessment is omitted. This representation grants no inspection, execution or acceptance.' };
  return JSON.stringify(table).length < JSON.stringify(value).length ? table : value;
}

/** Ordered references to the same paths already present in the file table. */
function pathReferences(value: JsonValue | undefined, files: readonly JsonObject[]): JsonValue | undefined {
  if (!Array.isArray(value) || !value.every(path => typeof path === 'string')) return value;
  const byPath = new Map<string, number>();
  for (const [index, file] of files.entries()) {
    const path = file['path'];
    if (typeof path !== 'string' || byPath.has(path)) return value;
    byPath.set(path, index);
  }
  const ranges: number[][] = [];
  for (const path of value) {
    const index = byPath.get(path);
    if (index === undefined) return value;
    const last = ranges.at(-1);
    if (last && last[1]! + 1 === index) last[1] = index;
    else ranges.push([index, index]);
  }
  const reference = { representation: 'file-row-ranges', ranges,
    meaning: 'The exact ordered path list: expand each inclusive zero-based [first,last] range into the paths of files rows in this same inventory. Repeated or out-of-order ranges retain their original order. This is not a count or a sample.' };
  return JSON.stringify(reference).length < JSON.stringify(value).length ? reference : value;
}

/**
 * Lossless human-readable projection for large source-read ledgers (> 80 reads):
 * keep every read carrying `returnedContent` as a plain object with its full path
 * (zero directory-index indirection), and group metadata-only reads by directory so
 * every read path, range, and line count remains directly readable without bloating
 * normal-context check budgets.
 */
function projectLargeSourceReads(rawReads: readonly JsonObject[]): {
  readonly sourceReads: JsonValue;
  readonly additionalVerifiedReadsByDirectory?: JsonObject;
  readonly additionalVerifiedReadsMeaning?: string;
} {
  const withContent: JsonObject[] = [];
  const byDir = new Map<string, string[]>();
  let metadataCount = 0;

  for (const read of rawReads) {
    const content = read['returnedContent'];
    if (typeof content === 'string' && content.length > 0) {
      withContent.push(read);
      continue;
    }
    const path = read['path'];
    if (typeof path !== 'string') {
      withContent.push(read);
      continue;
    }
    const slash = path.lastIndexOf('/');
    const dir = slash >= 0 ? path.slice(0, slash + 1) : './';
    const base = slash >= 0 ? path.slice(slash + 1) : path;
    const ranges = Array.isArray(read['returnedRanges'])
      ? (read['returnedRanges'] as JsonValue[]).filter((r): r is string => typeof r === 'string')
      : [];
    const lines = typeof read['returnedLines'] === 'number' ? read['returnedLines'] : undefined;
    const rangeText = ranges.join(',');
    const suffix = ranges.length === 1 && lines !== undefined && ranges[0] === `1-${lines}`
      ? ` (1-${lines})`
      : rangeText && lines !== undefined
        ? ` (${rangeText}; ${lines}L)`
        : lines !== undefined
          ? ` (${lines}L)`
          : rangeText
            ? ` (${rangeText})`
            : '';
    const list = byDir.get(dir);
    if (list) list.push(`${base}${suffix}`);
    else byDir.set(dir, [`${base}${suffix}`]);
    metadataCount += 1;
  }

  if (metadataCount === 0) {
    return { sourceReads: rawReads as JsonValue };
  }

  const grouped: JsonObject = {};
  for (const [dir, entries] of byDir) grouped[dir] = entries;
  return {
    sourceReads: withContent,
    additionalVerifiedReadsByDirectory: grouped,
    additionalVerifiedReadsMeaning:
      `Lossless directory index of ${metadataCount} additional verified host read-tool observations in this unit whose bodies were omitted for context budget (concatenate directory key and basename; parentheses list returned line ranges and line count). Every listed file was actually read by the unit.`,
  };
}

/**
 * The one rendering of a check state for judgment: large source-read ledgers
 * (> 80 rows) keep cited reads with `returnedContent` as plain objects with full
 * paths and group metadata-only reads into a lossless directory map; current-file
 * rows and the review inventory's file rows become lossless tables when smaller.
 */
export function projectCheckEvidence(state: JsonObject): JsonObject {
  const rawReads = state['sourceReads'];
  const projectedReads = Array.isArray(rawReads) && rawReads.length > 80 && rawReads.every(object)
    ? projectLargeSourceReads(rawReads)
    : undefined;
  const baseWithReads: JsonObject = projectedReads === undefined
    ? state
    : {
        ...state,
        sourceReads: projectedReads.sourceReads,
        ...(projectedReads.additionalVerifiedReadsByDirectory === undefined
          ? {}
          : {
              additionalVerifiedReadsByDirectory: projectedReads.additionalVerifiedReadsByDirectory,
              additionalVerifiedReadsMeaning: projectedReads.additionalVerifiedReadsMeaning!,
            }),
      };
  const host = baseWithReads['orchestration'];
  if (!object(host)) return baseWithReads;
  const currentFiles = observationTable(host['currentFiles']);
  const inventory = host['reviewInventory'];
  let reviewInventory = inventory;
  if (object(inventory) && Array.isArray(inventory['files']) && inventory['files'].every(object)) {
    const files = observationTable(inventory['files'], true);
    if (files !== inventory['files']) reviewInventory = { ...inventory, files: files!,
      ...(inventory['remainingFiles'] === undefined ? {} : { remainingFiles: pathReferences(inventory['remainingFiles'], inventory['files'])! }),
      ...(inventory['versionChecksPending'] === undefined ? {} : { versionChecksPending: pathReferences(inventory['versionChecksPending'], inventory['files'])! }) };
  }
  return {
    ...baseWithReads,
    orchestration: { ...host,
      ...(currentFiles === undefined ? {} : { currentFiles }), ...(reviewInventory === undefined ? {} : { reviewInventory }) },
  };
}
