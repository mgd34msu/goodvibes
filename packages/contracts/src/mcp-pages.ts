/** What the page of an MCP tool is told about the call it belongs to. */

/** A page an MCP server has, under the name of its tool. */
export interface PageOfServer {
  readonly uri: string;
  readonly title: string;
}

/** The answer of a tool as MCP has it. */
export interface McpCallResult {
  readonly content: readonly unknown[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
  readonly [field: string]: unknown;
}

export interface CallOfPage {
  readonly server: string;
  readonly uri: string;
  /** Missing when the server no longer has it. */
  readonly tool?: {
    readonly name: string;
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    readonly inputSchema: Readonly<Record<string, unknown>>;
  } | undefined;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly status: 'running' | 'done' | 'error' | 'cancelled';
  /** Missing while the call runs, and when it was stopped. */
  readonly result?: McpCallResult | undefined;
}
