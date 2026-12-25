/** What stand-ins for Codex in tests have in common: every conversation asks for the models and the settings. */
type Message = Record<string, unknown>;

/** The answer of a stand-in that has neither; undefined for every other message. */
export function noModels({ id, method }: Message): Message | undefined {
  return method === 'config/read' || method === 'model/list'
    ? { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } }
    : undefined;
}

/** Lets the test answer a message first. */
export function answerCodex(message: Message, send: (answer: Message) => void, onMessage: (message: Message, send: (answer: Message) => void) => void): void {
  let isAnswered = false;
  onMessage(message, (answer) => {
    isAnswered = true;
    send(answer);
  });
  const refusal = noModels(message);
  if (refusal && !isAnswered) send(refusal);
}
