/** Which skills and plugins a reply uses, told by its calls as they come. */
import type { ToolActivitySummary } from '@goodvibes/contracts';
import type { DriverMcpCall } from '@goodvibes/driver-core';
import { serverOfCall, toolsUsed, type CalledTool, type ToolsUsed } from '@goodvibes/usage-history/ledger';
import type { DaemonContext } from './daemon-context.ts';
import { toolNamed } from './mcp-pages.ts';
import { ownToolShownAs } from './native-tool-server.ts';

type Tools = Pick<DaemonContext, 'live' | 'mcpClients' | 'pluginHost' | 'tools'>;

export class CallsOfReply {
  private readonly calls = new Map<string, CalledTool>();

  constructor(private readonly daemon: Tools, private readonly sessionId: string) {}

  /** The row a call has in the chat. */
  shown({ callId, toolName, label }: Pick<ToolActivitySummary, 'callId' | 'toolName' | 'label'>): void {
    this.calls.set(callId, { toolName: this.calls.get(callId)?.toolName ?? toolName, label });
  }

  /** A program can name the tool of a server more closely than the row does. */
  named(callId: string, { toolName }: DriverMcpCall): void {
    this.calls.set(callId, { label: this.calls.get(callId)?.label ?? '', toolName });
  }

  used(): ToolsUsed {
    return toolsUsed(this.calls.values(), (call) => this.pluginOf(call));
  }

  private pluginOf(call: CalledTool): string | undefined {
    const { mcpClients, pluginHost } = this.daemon;
    return serverOfCall(call)
      ?? toolNamed(mcpClients, call.toolName)?.serverId
      ?? pluginHost.pluginOfTool(ownToolShownAs(this.daemon, this.sessionId, call.toolName) ?? call.toolName);
  }
}
