export {
  checkOwnerApproval,
  grantOwnerApproval,
  labelUntrustedContent,
  originOf,
  surfaceHasCommandAuthority,
  surfaceIsUntrusted,
  surfaceTrustTier,
  UNTRUSTED_CONTENT_RULE,
  UntrustedContentLedger,
  type ApprovalMismatch,
  type AuthoritySurface,
  type OwnerApproval,
  type RetainedTaintSource,
  type SurfaceTrustTier,
  type UntrustedContentEnvelope,
} from './untrusted-content.ts';
export {
  CONTENT_DERIVATION_SITE,
  describeContentTaint,
  extractEntryAddresses,
  extractExactMatchAddresses,
  findContentTaint,
  splitRecipientTokens,
  type TaintFinding,
  type TaintOptions,
  type TaintSource,
} from './content-taint.ts';
export {
  exactMatchFieldsForOutgoing,
  extractOutgoingFieldsForTool,
  extractOutgoingTaintSpecForTool,
  stripQuotedFieldsForTool,
  type OutgoingTaintSpec,
} from './outgoing-fields.ts';
export { isSurelyPrivate, type PrivateContentQuestion } from './private-content.ts';
