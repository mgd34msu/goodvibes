/**
 * Core policy request, decision, rule, and evaluator types for `@goodvibes/policy`.
 */

import type { ApprovalScope, AutonomyLevel, CallTarget, LookAhead, PermissionMode, RiskClass } from '@goodvibes/contracts';
import type { GateCalibrationRecord } from './gate-calibration-record.ts';
import type { TurnInputParty } from './product-reach.ts';
import type { TemporaryFolders } from './shell-ast/temporary-folder.ts';
import type { OwnerApproval, TaintFinding } from './taint/index.ts';

export const neverRunAtAll = (what: string): string => `This is never run, at any permission level: ${what}.`;

export type PolicyBatteryKind =
  | 'tool'
  | 'shell-exec'
  | 'edit-target'
  | 'link-host'
  | 'egress'
  | 'payment'
  | 'browser-action'
  | 'memory-promotion';

/** What the user wrote, newest last, and for an agent the task it was handed. */
export interface RequestContext {
  readonly userRequest: readonly string[];
  readonly task?: string | undefined;
}

export interface PolicyRequest {
  readonly sessionId: string;
  /** For a helper, the user's session it works for: the tools allowed and turned off there count for the helper too. */
  readonly userSessionId?: string | undefined;
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  /**
   * For a call that runs on another computer: which of its paths, and of the folders above them, stand for another place
   * there, from the workspace on. What the user allowed counts for that place, as it does here behind a link.
   */
  readonly placesThere?: ReadonlyMap<string, string> | undefined;
  /** What the command finds in TMPDIR, TEMP and TMP, an empty text for one that isn't set. Nothing where that isn't known. */
  readonly temporaryFolders?: ((isSandboxed: boolean) => TemporaryFolders | undefined) | undefined;
  /** As in `describeActivity` of the tool, for whoever asks the user. */
  readonly lookAhead?: LookAhead | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  /** The tool is one of a plugin, so what its input means is up to that. See `ownsItsInput` in tool-input.ts. */
  readonly ownsItsInput?: boolean | undefined;
  /** What it acts on, when its input names that by an ID. */
  readonly actsOn?: CallTarget | undefined;
  readonly rawCommandUnverifiable?: string | undefined;
  /** Whose work the action is part of. Levels act as chosen only for the owner's, whether they are watching or a schedule started it. */
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly sandboxed?: boolean | undefined;
  readonly mode: PermissionMode;
  /** At `high` the decision model decides alone in the owner's work. */
  readonly autonomyLevel?: AutonomyLevel | undefined;
  /** What the user asked for in this conversation; read only when the decision model decides alone. */
  readonly conversation?: (() => RequestContext) | undefined;
  /** The user typed this command: how it names what it deletes is up to them. */
  readonly typedByUser?: boolean | undefined;
  /** Why a fixed rule noticed this action; told to the decision model at High instead of asking the user. */
  readonly ruleConcern?: string | undefined;
  readonly battery?: PolicyBatteryKind | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Outgoing payload fields, which a single-use owner approval is bound to. */
  readonly outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
  /** Field names checked first by exact recipient/URL containment (e.g. `to`, `cc`, `bcc`, `url`). */
  readonly exactMatchFields?: readonly string[] | undefined;
  /** Delivery-envelope sender addresses permitted on auto-replies (NEVER from `From:` headers). */
  readonly replyToEnvelopeSenders?: readonly string[] | undefined;
  /** Reply fields whose quoted parent message is context rather than derivation. */
  readonly stripQuotedFields?: readonly string[] | undefined;
  /** Owner-owned addresses exempt from recipient taint when every recipient is owned. */
  readonly ownerAddresses?: readonly string[] | undefined;
  /** Single-use payload-bound owner approval grant overriding taint for exact approved fields. */
  readonly ownerApproval?: OwnerApproval | undefined;
}

export type PolicyDecision =
  | {
      readonly action: 'allow';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'memory' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly cached?: boolean | undefined;
      readonly isolateNetwork?: boolean | undefined;
      /** Medium or High ran this like Max, because no decision model is set (`unconfigured`) or the set one failed. */
      readonly modelUnavailableReason?: string | undefined;
      /** Full paths it deletes. */
      readonly deletes?: readonly string[] | undefined;
      /** What the `warn` rules of policy packs say about it. */
      readonly warnings?: readonly RuleWarning[] | undefined;
    }
  | {
      readonly action: 'deny';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'memory' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly taintFindings?: readonly TaintFinding[] | undefined;
    }
  | {
      readonly action: 'ask';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly hardBoundary?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly taintFindings?: readonly TaintFinding[] | undefined;
      readonly modelUnavailableReason?: string | undefined;
      readonly isolateNetwork?: boolean | undefined;
      readonly detectedDestinations?: readonly string[] | undefined;
      /** Full paths it deletes. */
      readonly deletes?: readonly string[] | undefined;
      /** What the `warn` rules of policy packs say about it. */
      readonly warnings?: readonly RuleWarning[] | undefined;
    };

/** Pluggable semantic Jev decision model port (used only when mode === 'jev-decides'). */
export interface JevEvaluator {
  /** Why it can't answer as it is set. */
  readonly cannotAnswer?: string | undefined;
  evaluate(request: PolicyRequest): Promise<{
    readonly verdict: 'allow' | 'deny' | 'ask';
    readonly reason: string;
    readonly decisionId?: string | undefined;
    readonly hardBoundary?: boolean | undefined;
    readonly modelUnavailableReason?: string | undefined;
    /** The model was not asked, because the input holds keys or is too long. */
    readonly notAsked?: boolean | undefined;
    readonly isolateNetwork?: boolean | undefined;
  }>;
}

export interface NeverRunPattern {
  readonly id: string;
  readonly pattern: string;
  readonly label: string;
}


export interface RememberedRule {
  readonly id?: string | undefined;
  readonly scope: ApprovalScope;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  /** Stands for exactly one command, site, file or target; `covers` says which. */
  readonly matchKey?: string | undefined;
  readonly covers?: string | undefined;
  /** The address of the only SSH host it counts for. Without one it counts wherever the tool runs. */
  readonly host?: string | undefined;
  /** The answer was there before the card, so the user hasn't looked at what this allows. */
  readonly inAdvance?: boolean | undefined;
  readonly action: 'allow' | 'deny';
  readonly createdAt?: number | undefined;
}

export interface PolicyPackRule {
  readonly id?: string | undefined;
  readonly scope?: ApprovalScope | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  /** In a rule that doesn't allow, `*` stands for any part of the name. */
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  /** What is anywhere in a command, as plain text. A rule that allows also needs the prefix. */
  readonly commandPattern?: string | undefined;
  readonly pathPrefix?: string | undefined;
  /** `warn` lets the call go on and tells the user the reason. */
  readonly action: 'allow' | 'deny' | 'ask' | 'warn';
  readonly reason?: string | undefined;
}

/** What a rule has to say about a call that goes on. */
export interface RuleWarning {
  /** Tells the rule from others, so that one is shown once for a turn. */
  readonly id: string;
  readonly text: string;
  /** Shown once in the whole chat. */
  readonly isForChat?: true | undefined;
}

export type PermissionRule = PolicyPackRule;

export interface CompiledPolicyPackRule {
  readonly id: string;
  readonly packId: string;
  readonly scope: ApprovalScope;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly commandPattern?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny' | 'ask' | 'warn';
  readonly reason?: string | undefined;
}

export interface CompiledNeverRunPattern {
  readonly id: string;
  readonly pattern: string;
  readonly re: RegExp;
  readonly label: string;
}

export interface PolicyRuleStore {
  load(): RememberedRule[];
  save(rule: RememberedRule): void;
  revoke?(id: string): boolean;
}

export const SEMANTIC_CACHE_MAX = 256;
export const SEMANTIC_CACHE_TTL_MS = 5 * 60_000;
export const MAX_OWNER_APPROVALS_PER_SESSION = 64;

export interface PolicyCalibrationUpdate {
  readonly record?: GateCalibrationRecord | null | undefined;
  readonly records?: readonly GateCalibrationRecord[] | undefined;
  readonly endpoint?: string | undefined;
  readonly reloadFromDisk?: boolean | undefined;
}
