export class KnowledgeSourceQualityHeldError extends Error {
  override readonly name = 'KnowledgeSourceQualityHeldError';
  constructor(readonly reason: 'unsettled' | 'unavailable' | 'no-match' | 'stale' | 'aborted' = 'unsettled') {
    super(reason === 'aborted' ? 'Knowledge source quality reading was cancelled; no source was authorized for use.' : reason === 'stale' ? 'Knowledge source changed during its quality reading; no source was written.' : reason === 'no-match' ? 'No eligible knowledge source supports the requested reference.' : 'Knowledge source quality did not settle; no source was authorized for use.');
  }
}
