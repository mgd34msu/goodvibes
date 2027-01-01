import { firstChars } from '@goodvibes/contracts';
import { CALL_LIMIT_MS, mapLimit, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { copyExactly, isLongNumber, parseJsonExactly } from '@goodvibes/redaction';
import { withoutNull, type JsonSchemaObject } from './json-schema.ts';
import { booleanValueBattery, paramFillBattery, whyNoAnswer } from './batteries.ts';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSafeOwnProp(obj: Record<string, unknown>, key: string, value: unknown): boolean {
  if (FORBIDDEN_PROTO_KEYS.has(key)) return false;
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return true;
}

/**
 * Two-phase tool-argument auto-repair + unknown-parameter Levenshtein typo hints.
 */

const ALIAS_FAMILIES: readonly (readonly string[])[] = [
  ['working_dir', 'cwd', 'working_directory', 'workdir'],
  ['stop_on_error', 'fail_fast'],
  ['max_results', 'limit', 'page_size'],
  ['tool', 'tool_name'],
  ['command', 'cli_command', 'command_name'],
  ['session_id', 'session'],
  ['path', 'file_path'],
  ['target', 'old_string', 'old_str', 'old_text'],
  ['replacement', 'new_string', 'new_str', 'new_text'],
];

const PLAIN_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const MAX_REPAIR_DEPTH = 32;
const MAX_REPAIR_NODES = 4_096;
const MAX_SEMANTIC_BOOLEAN_COERCIONS = 16;
/** The decision model is asked about so many of them at once. */
const READ_AT_ONCE = 8;

interface RepairWalkBudget {
  remaining: number;
}

function safeJsonStringifyBounded(value: unknown, maxChars = 65_536): string {
  const seen = new WeakSet<object>();
  try {
    const out = JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    if (typeof out !== 'string') return '';
    return firstChars(out, maxChars);
  } catch {
    return '[Unserializable]';
  }
}

export interface AutoRepairResult {
  readonly args: Record<string, unknown>;
  readonly repairs: readonly string[];
  readonly warnings: readonly string[];
  readonly unknownParamHints: readonly string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !isLongNumber(v);
}

/** The number of a plain decimal text, with all its digits. */
function numberOfText(text: string): unknown {
  const [, sign = '', whole = '', fraction] = /^([+-]?)0*(\d*?)(?:\.(\d+))?$/.exec(text) ?? [];
  return parseJsonExactly(`${sign === '-' ? '-' : ''}${whole || '0'}${fraction === undefined ? '' : `.${fraction}`}`);
}

function toSnakeCase(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

function toCamelCase(key: string): string {
  return key.replace(/[-_\s]+([a-zA-Z0-9])/g, (_m, ch: string) => ch.toUpperCase());
}

function normalizeEnumSpelling(s: string): string {
  return s.trim().toLowerCase().replace(/[-\s]+/g, '_');
}

function getProperties(schema: JsonSchemaObject | undefined): Record<string, JsonSchemaObject> | undefined {
  if (!schema || !isPlainObject(schema['properties'])) return undefined;
  const raw = schema['properties'] as Record<string, unknown>;
  const safe: Record<string, JsonSchemaObject> = Object.create(null) as Record<string, JsonSchemaObject>;
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !isPlainObject(v)) continue;
    safe[k] = withoutNull(v);
    hasAny = true;
  }
  return hasAny ? safe : undefined;
}

function getRequired(schema: JsonSchemaObject | undefined): string[] {
  if (!schema || !Array.isArray(schema['required'])) return [];
  return schema['required'].filter((x): x is string => typeof x === 'string' && !FORBIDDEN_PROTO_KEYS.has(x));
}

function getEnumValues(schema: JsonSchemaObject | undefined): string[] | undefined {
  if (!schema || !Array.isArray(schema['enum'])) return undefined;
  const strings = schema['enum'].filter((x): x is string => typeof x === 'string');
  return strings.length > 0 ? strings : undefined;
}

function getSchemaType(schema: JsonSchemaObject | undefined): string | undefined {
  if (!schema) return undefined;
  if (typeof schema['type'] === 'string') return schema['type'];
  if (isPlainObject(schema['properties'])) return 'object';
  return undefined;
}

export function editDistance(a: string, b: string, maxDist?: number): number {
  const m = a.length;
  const n = b.length;
  if (maxDist !== undefined && Math.abs(m - n) > maxDist) {
    return maxDist + 1;
  }
  const dp = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) dp[j] = j;
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const next = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      dp[j] = next;
      if (next < rowMin) rowMin = next;
      prev = tmp;
    }
    if (maxDist !== undefined && rowMin > maxDist) {
      return maxDist + 1;
    }
  }
  return dp[n]!;
}

interface PendingBooleanString {
  readonly target: Record<string, unknown>;
  readonly key: string;
  readonly raw: string;
}

function renameCaseAndAliases(
  obj: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  repairs: string[],
  depth = 0,
  activeArgs: Set<object> = new Set(),
  activeSchemas: Set<object> = new Set(),
  budget: RepairWalkBudget = { remaining: MAX_REPAIR_NODES },
): void {
  if (depth > MAX_REPAIR_DEPTH || budget.remaining <= 0) return;
  if (!schema || activeArgs.has(obj) || activeSchemas.has(schema)) return;
  const props = getProperties(schema);
  if (!props) return;
  budget.remaining -= 1;
  activeArgs.add(obj);
  activeSchemas.add(schema);
  try {
    const declared = Object.keys(props);
    const declaredSet = new Set(declared);

    // Rule 6: snake_case / camelCase variants
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || declaredSet.has(key)) continue;
      const snake = toSnakeCase(key);
      const camel = toCamelCase(key);
      const target = declaredSet.has(snake) ? snake : (declaredSet.has(camel) ? camel : undefined);
      if (target && !FORBIDDEN_PROTO_KEYS.has(target) && (!Object.hasOwn(obj, target) || obj[target] === undefined)) {
        if (setSafeOwnProp(obj, target, obj[key])) {
          delete obj[key];
          repairs.push(`Renamed '${key}' -> '${target}'`);
        }
      }
    }

    // Rule 7: cross-tool alias families (only when schema declares exactly one member of the family)
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || declaredSet.has(key)) continue;
      const normKey = toSnakeCase(key);
      for (const family of ALIAS_FAMILIES) {
        if (!family.includes(normKey)) continue;
        const matchingDeclared = declared.filter((d) => !FORBIDDEN_PROTO_KEYS.has(d) && family.includes(toSnakeCase(d)));
        if (matchingDeclared.length === 1) {
          const target = matchingDeclared[0]!;
          if (!Object.hasOwn(obj, target) || obj[target] === undefined) {
            if (setSafeOwnProp(obj, target, obj[key])) {
              delete obj[key];
              repairs.push(`Aliased '${key}' -> '${target}'`);
            }
          }
        }
        break;
      }
    }

    // Recurse into nested objects and array items
    for (const [k, propSchema] of Object.entries(props)) {
      if (budget.remaining <= 0) break;
      if (FORBIDDEN_PROTO_KEYS.has(k) || !isPlainObject(propSchema)) continue;
      const val = Object.hasOwn(obj, k) ? obj[k] : undefined;
      if (isPlainObject(val)) {
        renameCaseAndAliases(val, propSchema, repairs, depth + 1, activeArgs, activeSchemas, budget);
      } else if (Array.isArray(val) && isPlainObject(propSchema['items']) && !activeArgs.has(val)) {
        const itemSchema = propSchema['items'] as JsonSchemaObject;
        activeArgs.add(val);
        try {
          for (const item of val) {
            if (budget.remaining <= 0) break;
            if (isPlainObject(item)) {
              renameCaseAndAliases(item, itemSchema, repairs, depth + 1, activeArgs, activeSchemas, budget);
            }
          }
        } finally {
          activeArgs.delete(val);
        }
      }
    }
  } finally {
    activeArgs.delete(obj);
    activeSchemas.delete(schema);
  }
}

function relocateVerbosity(
  obj: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  repairs: string[],
): void {
  const props = getProperties(schema);
  if (!props) return;

  const outputSchema = Object.hasOwn(props, 'output') ? props['output'] : undefined;
  const outputProps = getProperties(outputSchema);
  const outputFormatEnum = outputProps && Object.hasOwn(outputProps, 'format') ? getEnumValues(outputProps['format']) : undefined;
  const topVerbosityEnum = Object.hasOwn(props, 'verbosity') ? getEnumValues(props['verbosity']) : undefined;

  // Misplaced top-level `verbosity | view | detail` when schema expects `output.format`
  if (outputFormatEnum) {
    for (const srcKey of ['verbosity', 'view', 'detail'] as const) {
      if (Object.hasOwn(props, srcKey)) continue;
      const raw = Object.hasOwn(obj, srcKey) ? obj[srcKey] : undefined;
      if (typeof raw !== 'string') continue;
      const norm = normalizeEnumSpelling(raw);
      const hits = outputFormatEnum.filter((v) => normalizeEnumSpelling(v) === norm);
      if (hits.length === 1) {
        const outObj = Object.hasOwn(obj, 'output') && isPlainObject(obj['output']) ? (obj['output'] as Record<string, unknown>) : {};
        if (!Object.hasOwn(outObj, 'format') || outObj['format'] === undefined) {
          outObj['format'] = hits[0]!;
          obj['output'] = outObj;
          delete obj[srcKey];
          repairs.push(`Relocated '${srcKey}' -> 'output.format'`);
        }
      }
    }
  }

  // Misplaced `output.format` when schema expects top-level `verbosity`
  if (
    topVerbosityEnum
    && !Object.hasOwn(props, 'output')
    && Object.hasOwn(obj, 'output')
    && isPlainObject(obj['output'])
    && Object.hasOwn(obj['output'], 'format')
    && typeof obj['output']['format'] === 'string'
  ) {
    const norm = normalizeEnumSpelling(obj['output']['format']);
    const hits = topVerbosityEnum.filter((v) => normalizeEnumSpelling(v) === norm);
    if (hits.length === 1 && (!Object.hasOwn(obj, 'verbosity') || obj['verbosity'] === undefined)) {
      obj['verbosity'] = hits[0]!;
      delete obj['output'];
      repairs.push(`Relocated 'output.format' -> 'verbosity'`);
    }
  }
}

function repairShapesAndScalars(
  obj: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  repairs: string[],
  pendingBooleans: PendingBooleanString[],
  depth = 0,
  activeArgs: Set<object> = new Set(),
  activeSchemas: Set<object> = new Set(),
  budget: RepairWalkBudget = { remaining: MAX_REPAIR_NODES },
): void {
  if (depth > MAX_REPAIR_DEPTH || budget.remaining <= 0) return;
  if (!schema || activeArgs.has(obj) || activeSchemas.has(schema)) return;
  const props = getProperties(schema);
  if (!props) return;
  budget.remaining -= 1;
  activeArgs.add(obj);
  activeSchemas.add(schema);
  try {
    for (const [k, propSchema] of Object.entries(props)) {
      if (budget.remaining <= 0) break;
      if (FORBIDDEN_PROTO_KEYS.has(k) || !isPlainObject(propSchema)) continue;
      const val = Object.hasOwn(obj, k) ? obj[k] : undefined;
      if (val === undefined || val === null) continue;
      const expected = getSchemaType(propSchema);

      // Rule 8: object & array shape coercion
      if (expected === 'object' && typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            const parsed = parseJsonExactly(trimmed);
            if (isPlainObject(parsed)) {
              setSafeOwnProp(obj, k, parsed);
              repairs.push(`Parsed JSON object string for '${k}'`);
            }
          } catch {
            // Leave untouched if invalid JSON
          }
        } else {
          const subProps = getProperties(propSchema);
          if (subProps) {
            const req = getRequired(propSchema);
            const stringFields = Object.entries(subProps)
              .filter(([name, s]) => !FORBIDDEN_PROTO_KEYS.has(name) && getSchemaType(s) === 'string')
              .map(([name]) => name);
            const wrapField =
              req.length === 1 && stringFields.includes(req[0]!)
                ? req[0]!
                : (req.length === 0 && stringFields.length > 0 ? stringFields[0]! : undefined);
            if (wrapField && !FORBIDDEN_PROTO_KEYS.has(wrapField)) {
              const wrapped: Record<string, unknown> = {};
              setSafeOwnProp(wrapped, wrapField, val);
              setSafeOwnProp(obj, k, wrapped);
              repairs.push(`Wrapped string for '${k}' into { ${wrapField} }`);
            }
          }
        }
      } else if (expected === 'array' && !Array.isArray(val)) {
        if (typeof val === 'string' && val.trim().startsWith('[')) {
          try {
            const parsed = parseJsonExactly(val.trim());
            if (Array.isArray(parsed)) {
              setSafeOwnProp(obj, k, parsed);
              repairs.push(`Parsed JSON array string for '${k}'`);
            } else {
              setSafeOwnProp(obj, k, [val]);
              repairs.push(`Wrapped scalar '${k}' into single-element array`);
            }
          } catch {
            setSafeOwnProp(obj, k, [val]);
            repairs.push(`Wrapped scalar '${k}' into single-element array`);
          }
        } else {
          setSafeOwnProp(obj, k, [val]);
          repairs.push(`Wrapped scalar '${k}' into single-element array`);
        }
      }

      const cur = obj[k];

      // Rule 3: strict plain-decimal number/integer coercion (refuses hex `0x10`, scientific `1e3`, `Infinity`)
      if ((expected === 'number' || expected === 'integer') && typeof cur === 'string') {
        const trimmed = cur.trim();
        if (PLAIN_DECIMAL_RE.test(trimmed)) {
          const num = Number(trimmed);
          if (Number.isFinite(num) && (expected === 'number' || Number.isInteger(num))) {
            const exact = numberOfText(trimmed);
            setSafeOwnProp(obj, k, exact);
            repairs.push(`Coerced decimal string '${k}' -> ${JSON.stringify(exact)}`);
          }
        }
      } else if (expected === 'string' && isLongNumber(cur)) {
        setSafeOwnProp(obj, k, cur.rawJSON);
        repairs.push(`Took the number '${k}' as text`);
      }

      // Rule 4: literal boolean coercion (`'true'`/`'false'`; other strings queued for Phase 2 System One reading)
      if (expected === 'boolean' && typeof cur === 'string') {
        const trimmed = cur.trim();
        if (trimmed === 'true') {
          setSafeOwnProp(obj, k, true);
          repairs.push(`Coerced '${k}' -> true`);
        } else if (trimmed === 'false') {
          setSafeOwnProp(obj, k, false);
          repairs.push(`Coerced '${k}' -> false`);
        } else if (trimmed.length > 0) {
          pendingBooleans.push({ target: obj, key: k, raw: trimmed });
        }
      }

      // Rule 5: enum normalization (case-insensitive, then normalized kebab/snake/space)
      const enumVals = getEnumValues(propSchema);
      if (enumVals && typeof cur === 'string' && !enumVals.includes(cur)) {
        const lower = cur.toLowerCase();
        const ciMatch = enumVals.find((e) => e.toLowerCase() === lower);
        if (ciMatch) {
          setSafeOwnProp(obj, k, ciMatch);
          repairs.push(`Normalized enum '${k}': '${cur}' -> '${ciMatch}'`);
        } else {
          const norm = normalizeEnumSpelling(cur);
          const normMatches = enumVals.filter((e) => normalizeEnumSpelling(e) === norm);
          if (normMatches.length === 1) {
            setSafeOwnProp(obj, k, normMatches[0]!);
            repairs.push(`Normalized enum '${k}': '${cur}' -> '${normMatches[0]!}'`);
          }
        }
      }

      // Recurse into nested objects / array items
      const after = obj[k];
      if (isPlainObject(after)) {
        repairShapesAndScalars(after, propSchema, repairs, pendingBooleans, depth + 1, activeArgs, activeSchemas, budget);
      } else if (Array.isArray(after) && isPlainObject(propSchema['items']) && !activeArgs.has(after)) {
        const itemSchema = propSchema['items'] as JsonSchemaObject;
        activeArgs.add(after);
        try {
          for (const item of after) {
            if (budget.remaining <= 0) break;
            if (isPlainObject(item)) {
              repairShapesAndScalars(item, itemSchema, repairs, pendingBooleans, depth + 1, activeArgs, activeSchemas, budget);
            }
          }
        } finally {
          activeArgs.delete(after);
        }
      }
    }
  } finally {
    activeArgs.delete(obj);
    activeSchemas.delete(schema);
  }
}

function collectUnknownParametersWalk(
  toolName: string,
  args: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  prefix: string,
  depth: number,
  activeArgs: Set<object>,
  activeSchemas: Set<object>,
  budget: RepairWalkBudget,
  hints: string[],
): void {
  if (depth > MAX_REPAIR_DEPTH || budget.remaining <= 0) return;
  if (!schema || activeArgs.has(args) || activeSchemas.has(schema)) return;
  const props = getProperties(schema);
  if (!props) return;
  budget.remaining -= 1;
  activeArgs.add(args);
  activeSchemas.add(schema);
  try {
    const declared = Object.keys(props);
    const additional = schema['additionalProperties'];
    const isClosed = additional === false || (additional === undefined && declared.length > 0);
    const hostArgs = Array.isArray(schema['hostArguments'])
      ? new Set(schema['hostArguments'].filter((x): x is string => typeof x === 'string'))
      : new Set<string>();

    if (isClosed) {
      for (const key of Object.keys(args)) {
        if (Object.hasOwn(props, key) || hostArgs.has(key)) continue;
        let closest: string | undefined;
        let closestDist = Number.POSITIVE_INFINITY;
        for (const name of declared) {
          const threshold = Math.max(1, Math.floor(Math.min(key.length, name.length) / 3));
          if (Math.abs(key.length - name.length) > threshold) continue;
          const d = editDistance(key.toLowerCase(), name.toLowerCase(), threshold);
          if (d <= threshold && d < closestDist) {
            closest = name;
            closestDist = d;
          }
        }
        const fullKey = `${prefix}${key}`;
        if (closest) {
          hints.push(`${toolName} got the unknown parameter '${fullKey}', which is not in the tool's schema and is likely ignored. Did you mean '${prefix}${closest}'?`);
        } else {
          hints.push(`${toolName} got the unknown parameter '${fullKey}', which is not in the tool's schema and is likely ignored. Accepted here: ${declared.join(', ')}.`);
        }
      }
    }

    for (const [k, propSchema] of Object.entries(props)) {
      if (budget.remaining <= 0) break;
      const val = Object.hasOwn(args, k) ? args[k] : undefined;
      if (isPlainObject(val)) {
        collectUnknownParametersWalk(toolName, val, propSchema, `${prefix}${k}.`, depth + 1, activeArgs, activeSchemas, budget, hints);
      } else if (Array.isArray(val) && isPlainObject(propSchema['items']) && !activeArgs.has(val)) {
        const itemSchema = propSchema['items'] as JsonSchemaObject;
        if (
          Object.hasOwn(itemSchema, 'oneOf')
          || Object.hasOwn(itemSchema, 'anyOf')
          || Object.hasOwn(itemSchema, 'allOf')
          || Object.hasOwn(itemSchema, '$ref')
        ) {
          continue;
        }
        activeArgs.add(val);
        try {
          for (let i = 0; i < val.length; i += 1) {
            if (budget.remaining <= 0) break;
            const item = val[i];
            if (isPlainObject(item)) {
              collectUnknownParametersWalk(toolName, item, itemSchema, `${prefix}${k}[${i}].`, depth + 1, activeArgs, activeSchemas, budget, hints);
            }
          }
        } finally {
          activeArgs.delete(val);
        }
      }
    }
  } finally {
    activeArgs.delete(args);
    activeSchemas.delete(schema);
  }
}

/**
 * Phase 3: collect unknown-parameter Levenshtein typo hints recursively on closed schemas.
 */
export function collectUnknownParameters(
  toolName: string,
  args: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  prefix = '',
): string[] {
  const hints: string[] = [];
  collectUnknownParametersWalk(
    toolName,
    args,
    schema,
    prefix,
    0,
    new Set(),
    new Set(),
    { remaining: MAX_REPAIR_NODES },
    hints,
  );
  return hints;
}

/**
 * Pure synchronous Phase 1 format repairs (`formatRepairs`).
 */
export function formatRepairs(
  toolName: string,
  rawArgs: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
): { readonly args: Record<string, unknown>; readonly repairs: string[]; readonly pendingBooleans: PendingBooleanString[] } {
  const args = copyExactly(rawArgs);
  const repairs: string[] = [];
  const pendingBooleans: PendingBooleanString[] = [];

  // Rule 1: `agent` mode inference
  if (toolName === 'agent' && args['mode'] === undefined) {
    const task = args['task'];
    const template = args['template'];
    if ((typeof task === 'string' && task.trim().length > 0) || typeof template === 'string') {
      args['mode'] = 'spawn';
      repairs.push("Inferred agent mode='spawn'");
    }
  }

  renameCaseAndAliases(args, schema, repairs);
  relocateVerbosity(args, schema, repairs);
  repairShapesAndScalars(args, schema, repairs, pendingBooleans);
  // Re-run alias/case normalization & scalar repair after stringified objects/arrays are parsed
  const beforeSecondPass = repairs.length;
  renameCaseAndAliases(args, schema, repairs);
  if (repairs.length > beforeSecondPass) {
    relocateVerbosity(args, schema, repairs);
    repairShapesAndScalars(args, schema, repairs, pendingBooleans);
  }

  return { args, repairs, pendingBooleans };
}

/**
 * Full 2-phase tool-argument repair + Phase 3 Levenshtein typo hints.
 */
export async function repairToolCall(
  toolName: string,
  rawArgs: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  options?: {
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<AutoRepairResult> {
  const phase1 = formatRepairs(toolName, rawArgs, schema);
  const args = phase1.args;
  const repairs = [...phase1.repairs];
  const warnings: string[] = [];

  // Phase 2: optional System One readings for non-literal booleans and missing required string params
  if (phase1.pendingBooleans.length > 0) {
    if (!options?.judgmentPort) {
      const listed = phase1.pendingBooleans.slice(0, MAX_SEMANTIC_BOOLEAN_COERCIONS).map((b) => b.key).join(', ');
      const extraCount = phase1.pendingBooleans.length - MAX_SEMANTIC_BOOLEAN_COERCIONS;
      warnings.push(
        `Skipped semantic boolean coercion for ${listed}${extraCount > 0 ? ` (+${extraCount} more)` : ''} (no decision port configured).`,
      );
    } else {
      const boundedBooleans = phase1.pendingBooleans.slice(0, MAX_SEMANTIC_BOOLEAN_COERCIONS);
      if (phase1.pendingBooleans.length > MAX_SEMANTIC_BOOLEAN_COERCIONS) {
        warnings.push(
          `Skipped ${phase1.pendingBooleans.length - MAX_SEMANTIC_BOOLEAN_COERCIONS} additional semantic boolean coercion(s) (max ${MAX_SEMANTIC_BOOLEAN_COERCIONS} per call).`,
        );
      }
      const port = options.judgmentPort;
      const read = await mapLimit(boundedBooleans.filter(({ key }) => !FORBIDDEN_PROTO_KEYS.has(key)), READ_AT_ONCE, async (item) => {
        if (options.signal?.aborted) return { item };
        try {
          const { readings } = await withCallLimit(port, CALL_LIMIT_MS, options.signal, (signal) => booleanValueBattery.run(
            port,
            { tool: toolName, param: item.key, raw: item.raw },
            { site: 'tools-core.auto-repair.boolean', signal },
          ));
          return { item, reading: readings.value };
        } catch (err) {
          return { item, problem: `Decision reading failed for boolean param '${item.key}'${whyNoAnswer(err)}` };
        }
      });
      for (const { item, reading, problem } of read) {
        if (problem) warnings.push(problem);
        if (reading?.outcome === 'act' && (reading.choice === 'true' || reading.choice === 'false')) {
          if (setSafeOwnProp(item.target, item.key, reading.choice === 'true')) {
            const displayRaw = item.raw.length > 120 ? `${firstChars(item.raw, 120)}...` : item.raw;
            repairs.push(`Semantically coerced '${item.key}' ('${displayRaw}') -> ${reading.choice}`);
          }
        }
      }
    }
  }

  // Missing required string params with spare unknown string args
  const props = getProperties(schema);
  if (props && options?.judgmentPort && !options.signal?.aborted) {
    const required = getRequired(schema);
    const missingReqStrings = required.filter(
      (r) => !FORBIDDEN_PROTO_KEYS.has(r) && (!Object.hasOwn(args, r) || args[r] === undefined) && Object.hasOwn(props, r) && getSchemaType(props[r]) === 'string',
    );
    const spareStrings = Object.keys(args).filter(
      (k) => !FORBIDDEN_PROTO_KEYS.has(k) && !Object.hasOwn(props, k) && typeof args[k] === 'string',
    );
    if (missingReqStrings.length === 1 && spareStrings.length === 1) {
      const targetKey = missingReqStrings[0]!;
      const spareKey = spareStrings[0]!;
      const candidate = copyExactly(args);
      setSafeOwnProp(candidate, targetKey, candidate[spareKey]);
      delete candidate[spareKey];
      try {
        const port = options.judgmentPort;
        const run = await withCallLimit(port, CALL_LIMIT_MS, options.signal, (signal) => paramFillBattery.run(
          port,
          {
            tool: toolName,
            original: safeJsonStringifyBounded(rawArgs),
            repaired: safeJsonStringifyBounded(candidate),
          },
          { site: 'tools-core.auto-repair.param-fill', signal },
        ));
        if (run.readings.preserves_intent.outcome === 'act' && run.readings.preserves_intent.verdict === 'yes') {
          if (setSafeOwnProp(args, targetKey, args[spareKey])) {
            delete args[spareKey];
            repairs.push(`Mapped spare string '${spareKey}' -> required '${targetKey}'`);
          }
        }
      } catch (err) {
        warnings.push(`Decision reading failed while mapping '${spareKey}' -> '${targetKey}'${whyNoAnswer(err)}`);
      }
    }
  }

  const unknownParamHints = collectUnknownParameters(toolName, args, schema);
  return { args, repairs, warnings, unknownParamHints };
}
