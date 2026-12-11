import { redactLocalText } from '@goodvibes/redaction';
import { getToolJsonSchema, type ToolRegistry } from './index.ts';

export interface McpServerPolicyCheck {
  (input: { readonly toolName: string; readonly riskClass: string; readonly args: unknown }): Promise<{ readonly allowed: boolean; readonly reason?: string }> | { readonly allowed: boolean; readonly reason?: string };
}

export interface McpStdioServerOptions {
  readonly tools: ToolRegistry;
  readonly workspaceRoot: string;
  readonly sessionId?: string | undefined;
  readonly serverName?: string | undefined;
  readonly serverVersion?: string | undefined;
  readonly policyCheck?: McpServerPolicyCheck | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly writeLine: (line: string) => void;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
}

/**
 * MCP (Model Context Protocol) JSON-RPC 2.0 stdio server exposing GoodVibes tools
 * (`initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `prompts/list`)
 * with policy gating and local secret redaction.
 */
export class McpStdioServer {
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly sessionId: string;

  constructor(private readonly options: McpStdioServerOptions) {
    this.serverName = options.serverName ?? 'goodvibes-mcp-server';
    this.serverVersion = options.serverVersion ?? '4.0.0-alpha.1';
    this.sessionId = options.sessionId ?? 'mcp-server';
  }

  private reply(id: string | number | null | undefined, result: unknown): void {
    if (id === undefined) return;
    this.options.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  private replyError(id: string | number | null | undefined, code: number, message: string): void {
    if (id === undefined) return;
    this.options.writeLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
  }

  async handleLine(rawLine: string): Promise<void> {
    const line = rawLine.trim();
    if (!line) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.replyError(null, -32700, 'Parse error');
      return;
    }
    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      this.replyError(req?.id ?? null, -32600, 'Invalid Request');
      return;
    }

    const { id, method, params } = req;
    if (method === 'notifications/initialized') return;

    if (method === 'initialize') {
      this.reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: this.serverName, version: this.serverVersion },
      });
      return;
    }

    if (method === 'ping') {
      this.reply(id, {});
      return;
    }

    if (method === 'resources/list') {
      this.reply(id, { resources: [] });
      return;
    }

    if (method === 'prompts/list') {
      this.reply(id, { prompts: [] });
      return;
    }

    if (method === 'tools/list') {
      const tools = this.options.tools.list().map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: getToolJsonSchema(t),
      }));
      this.reply(id, { tools });
      return;
    }

    if (method === 'tools/call') {
      const rec = (params && typeof params === 'object' ? params : {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof rec.name === 'string' ? rec.name.trim() : '';
      const tool = toolName ? this.options.tools.get(toolName) : undefined;
      if (!tool) {
        this.replyError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      const parsed = tool.inputSchema.safeParse(rec.arguments ?? {});
      if (!parsed.success) {
        this.replyError(id, -32602, `Invalid arguments for ${tool.name}: ${parsed.error.message}`);
        return;
      }
      const extraSecrets = this.options.secretValuesProvider?.();
      if (this.options.policyCheck) {
        try {
          const decision = await this.options.policyCheck({
            toolName: tool.name,
            riskClass: tool.riskClass,
            args: parsed.data,
          });
          if (!decision.allowed) {
            const safeReason = redactLocalText(decision.reason ?? `Tool "${tool.name}" denied by policy`, extraSecrets);
            this.reply(id, {
              content: [{ type: 'text', text: safeReason }],
              isError: true,
            });
            return;
          }
        } catch (err) {
          const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
          this.reply(id, {
            content: [{ type: 'text', text: `Policy check failed: ${safeMsg}` }],
            isError: true,
          });
          return;
        }
      }
      try {
        const controller = new AbortController();
        const out = await tool.execute(parsed.data, {
          sessionId: this.sessionId,
          workspaceRoot: this.options.workspaceRoot,
          signal: controller.signal,
          secretValuesProvider: this.options.secretValuesProvider,
        });
        const content: Array<Record<string, unknown>> = [
          { type: 'text', text: redactLocalText(out.ok ? out.output : (out.error ?? out.output), extraSecrets) },
        ];
        for (const img of out.images ?? []) {
          if (img.mimeType.startsWith('image/')) {
            content.push({ type: 'image', data: img.dataBase64, mimeType: img.mimeType });
          }
        }
        this.reply(id, { content, isError: !out.ok });
      } catch (err) {
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
        this.reply(id, { content: [{ type: 'text', text: msg }], isError: true });
      }
      return;
    }

    this.replyError(id, -32601, `Method not found: ${method}`);
  }
}
