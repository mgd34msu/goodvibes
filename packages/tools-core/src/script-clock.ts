import { unrefTimer } from '@goodvibes/contracts';

/** A call to an MCP server may take as long as it needs, also when a script makes it. */
export const stopsScriptClock = (toolName: string): boolean => toolName.startsWith('mcp:');

/** The time limit of a script. It stands still while the script waits for a call to an MCP server. */
export class ScriptClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private waits = 0;

  constructor(private leftMs: number, private readonly onEnd: () => void) {
    this.run();
  }

  private run(): void {
    this.startedAt = performance.now();
    this.timer = setTimeout(this.onEnd, Math.max(1, this.leftMs));
    unrefTimer(this.timer);
  }

  callStarted(toolName: string): void {
    if (!stopsScriptClock(toolName)) return;
    this.waits += 1;
    if (this.waits > 1 || this.timer === undefined) return;
    clearTimeout(this.timer);
    this.leftMs -= performance.now() - this.startedAt;
  }

  callEnded(toolName: string): void {
    if (!stopsScriptClock(toolName)) return;
    this.waits -= 1;
    if (this.waits === 0 && this.timer !== undefined) this.run();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
