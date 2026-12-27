/** What is in the input of a tool call. */

type InputObject = Readonly<Record<string, unknown>>;

/** A call, as far as it says whose words its input is written in. */
export interface CallOfTool {
  readonly toolName: string;
  readonly rawInput?: InputObject | undefined;
  /** Set for the tool of a plugin. Those of MCP servers are known by their names. */
  readonly ownsItsInput?: boolean | undefined;
}

/**
 * Whether only the author of the tool knows what the input means, as with the tools of plugins and MCP servers. What is
 * called `command`, `args` or `patch` there needn't be one, so nothing is wrong with it for not looking like one. A command
 * or path in it is still read and judged.
 * `mcp:server:tool` is the name with GoodVibes' own agent, `mcp__server__tool` with other programs.
 */
export function ownsItsInput(call: CallOfTool): boolean {
  return call.ownsItsInput === true || /^mcp(?::|__)/i.test(call.toolName);
}

const TEXT_EDITS: ReadonlySet<string> = new Set(['edit', 'multi_edit']);

const withoutTarget = (object: InputObject): InputObject =>
  Object.fromEntries(Object.entries(object).filter(([name, value]) => name !== 'target' || typeof value !== 'string'));

/** The input as far as paths can stand in it. GoodVibes' own edits name their file with `path`, and their `target` is the text they look for in it. */
export function inputWithPaths(call: CallOfTool): InputObject | undefined {
  const { rawInput, toolName } = call;
  if (!rawInput || !TEXT_EDITS.has(toolName) || ownsItsInput(call) || typeof rawInput['path'] !== 'string') return rawInput;
  const input = withoutTarget(rawInput);
  const edits = input['edits'];
  if (!Array.isArray(edits)) return input;
  return { ...input, edits: edits.map((one: unknown) => (typeof one === 'object' && one !== null && !Array.isArray(one) ? withoutTarget(one as InputObject) : one)) };
}

/**
 * Goes through the objects of an input, however deep they are nested: each before what is in it, and in the order they
 * stand there. `look` names with `into` what to go on with, which can be a list too. The first thing it answers with
 * ends the walk and is the result.
 * No function calls itself here, because an input can be nested deeper than that is possible.
 */
export function walkInput<Known, Found>(
  input: unknown,
  known: Known,
  look: (object: InputObject, known: Known, into: (inner: unknown, known: Known) => void) => Found | undefined,
): Found | undefined {
  const seen = new Set<unknown>();
  const waiting: Array<readonly [unknown, Known]> = [];
  const into = (inner: unknown, its: Known): void => {
    if (inner === null || typeof inner !== 'object' || seen.has(inner)) return;
    seen.add(inner);
    waiting.push([inner, its]);
  };
  into(input, known);
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const [node, its] = next;
    const first = waiting.length;
    if (Array.isArray(node)) {
      for (const item of node) into(item, its);
    } else {
      const found = look(node as InputObject, its, into);
      if (found !== undefined) return found;
    }
    // The last one is taken first, so the new ones are turned round.
    for (let left = first, right = waiting.length - 1; left < right; left += 1, right -= 1) {
      [waiting[left], waiting[right]] = [waiting[right]!, waiting[left]!];
    }
  }
  return undefined;
}
