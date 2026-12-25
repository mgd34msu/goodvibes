import type { AutonomyLevel } from '@goodvibes/contracts';

/** Which kinds of request reach the client; Codex answers the others itself with no. */
interface CodexGranularApproval {
  readonly sandbox_approval: boolean;
  readonly rules: boolean;
  readonly skill_approval: boolean;
  readonly request_permissions: boolean;
  readonly mcp_elicitations: boolean;
}

export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never' | { readonly granular: CodexGranularApproval };

export type CodexSandboxPolicy =
  | { readonly type: 'readOnly' }
  | { readonly type: 'workspaceWrite'; readonly writableRoots?: readonly string[] }
  | { readonly type: 'dangerFullAccess' };

export interface CodexPermissions {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly approvalsReviewer: 'user' | 'auto_review';
  readonly sandboxPolicy: CodexSandboxPolicy;
}

interface SessionFolders {
  /** Folders beside the working folder that the session may write in. */
  readonly writableRoots: readonly string[];
  readonly cwdReadOnly: boolean;
}

/** Not `never`: that also turns down what an MCP server asks the user. */
const SERVER_PROMPTS_ONLY: CodexApprovalPolicy = {
  granular: {
    sandbox_approval: false,
    rules: false,
    skill_approval: false,
    request_permissions: false,
    mcp_elicitations: true,
  },
};

/** What a level means for Codex: when it asks, who looks at the requests, and what its sandbox lets through. */
export function codexPermissionsForLevel(level: AutonomyLevel, folders: SessionFolders): CodexPermissions {
  switch (level) {
    case 'off':
    case 'low':
      return { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } };
    case 'medium':
    case 'high':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: level === 'high' ? 'auto_review' : 'user',
        sandboxPolicy: workspaceSandbox(folders),
      };
    case 'max':
    case 'yolo':
      return {
        approvalPolicy: SERVER_PROMPTS_ONLY,
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
  }
}

function workspaceSandbox(folders: SessionFolders): CodexSandboxPolicy {
  // `workspaceWrite` always opens the working folder; a folder marked read-only has to be asked for.
  if (folders.cwdReadOnly) return { type: 'readOnly' };
  return folders.writableRoots.length > 0
    ? { type: 'workspaceWrite', writableRoots: [...folders.writableRoots] }
    : { type: 'workspaceWrite' };
}
