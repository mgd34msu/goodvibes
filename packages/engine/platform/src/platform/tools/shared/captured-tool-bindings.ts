/**
 * Identity tables binding captured tool instances to their construction-owned
 * contract input authority. Leaf module shared by captured tool factories,
 * captured-input-tools, and channel-project without circular imports.
 */
import type { ContractInputAuthority } from '../../contract/input-authority.js';
import type { Tool } from '../../types/tools.js';

const capturedExecTools = new WeakMap<Tool, ContractInputAuthority>();
const capturedReplTools = new WeakMap<Tool, ContractInputAuthority>();
const capturedRegistryTools = new WeakMap<Tool, ContractInputAuthority>();

export function registerCapturedExecTool(tool: Tool, authority: ContractInputAuthority): void {
  capturedExecTools.set(tool, authority);
}

/** Tool names/model arguments cannot manufacture a captured backend binding. */
export function isCapturedExecTool(tool: Tool, authority: ContractInputAuthority): boolean {
  return capturedExecTools.get(tool) === authority;
}

/** Whether this tool is a captured step's own exec (any authority): a wrapper must leave it as built, or it stops working. */
export function isAnyCapturedExecTool(tool: Tool): boolean {
  return capturedExecTools.has(tool);
}

export function registerCapturedReplTool(tool: Tool, authority: ContractInputAuthority): void {
  capturedReplTools.set(tool, authority);
}

export function isCapturedReplTool(tool: Tool, authority: ContractInputAuthority): boolean {
  return capturedReplTools.get(tool) === authority;
}

/** Whether this tool is a captured step's own REPL (any authority): a wrapper must leave it as built, or it stops working. */
export function isAnyCapturedReplTool(tool: Tool): boolean {
  return capturedReplTools.has(tool);
}

export function registerCapturedRegistryTool(tool: Tool, authority: ContractInputAuthority): void {
  capturedRegistryTools.set(tool, authority);
}

export function isCapturedRegistryTool(tool: Tool, authority: ContractInputAuthority): boolean {
  return capturedRegistryTools.get(tool) === authority;
}
