/**
 * Core policy request, decision, rule, and evaluator types for `@goodvibes/policy`.
 */

import type { ApprovalScope, AutonomyLevel, PermissionMode, RiskClass } from '@goodvibes/contracts';
import type { GateCalibrationRecord } from './gate-calibration-record.ts';
import type { TurnInputParty } from './product-reach.ts';
import type { OwnerApproval, TaintFinding } from './taint/index.ts';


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
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly rawCommandUnverifiable?: string | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly sandboxed?: boolean | undefined;
  readonly mode: PermissionMode;
  /** True for a session turn at `high` or `max` autonomy with the owner present; see `sendsOutward`. */
  readonly selfDriving?: boolean | undefined;
  /** True when the owner can answer: not for sessions a schedule or an incoming event started. Levels act as chosen only then. */
  readonly ownerPresent?: boolean | undefined;
  /** At `high` with the owner present the decision model decides alone. */
  readonly autonomyLevel?: AutonomyLevel | undefined;
  /** What the user asked for in this conversation; read only when the decision model decides alone. */
  readonly conversation?: (() => RequestContext) | undefined;
  /** The user typed this command: how it names what it deletes is up to them. */
  readonly typedByUser?: boolean | undefined;
  /** Why a fixed rule noticed this action; told to the decision model at High instead of asking the user. */
  readonly ruleConcern?: string | undefined;
  readonly battery?: PolicyBatteryKind | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Outgoing payload fields for per-field semantic content-taint checking when a session is exposed. */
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
      readonly networkIsolatedByExposure?: boolean | undefined;
      readonly detectedDestinations?: readonly string[] | undefined;
      /** Full paths it deletes. */
      readonly deletes?: readonly string[] | undefined;
    };

/** Pluggable semantic Jev decision model port (used only when mode === 'jev-decides'). */
export interface JevEvaluator {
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
  readonly action: 'allow' | 'deny';
  readonly createdAt?: number | undefined;
}

export interface PolicyPackRule {
  readonly id?: string | undefined;
  readonly scope?: ApprovalScope | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny' | 'ask';
  readonly reason?: string | undefined;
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
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny' | 'ask';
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
