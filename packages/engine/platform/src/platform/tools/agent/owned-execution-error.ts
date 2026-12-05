/** An owned spawn was refused before admission because its driver cannot join. */
export class OwnedAgentExecutionUnavailableError extends Error {
  override readonly name = 'OwnedAgentExecutionUnavailableError';
  readonly code = 'OWNED_AGENT_EXECUTION_UNSUPPORTED' as const;
}
