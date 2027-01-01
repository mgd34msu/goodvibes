/** What is said when an outside program is gone although it is still needed: the same for every program. */

/** `said` is what the program wrote last. More than one line of it begins below the sentence. */
export const saidLast = (said: string): string =>
  (said ? `It said last:${said.includes('\n') ? '\n' : ' '}${said}` : 'It did not say why.');

export const programEnded = (name: string, said: string): string => `${name} has ended. ${saidLast(said)}`;

/** GoodVibes itself has closed what ran for the chat, while something was still asked of it. */
export const programClosed = (name: string): string => `${name} was closed for this chat meanwhile. It starts again with the next message.`;

export const programBusy = (name: string): string => `${name} is still answering in this chat. Wait until it is done, or stop it first.`;

export const programStopping = (name: string): string => `${name} is still ending the reply that was stopped. Send the message again in a moment.`;

/** The name of the program, if a text is that sentence: for where only the text of an error arrives. */
export const endedProgram = (text: string): string | undefined =>
  /^([^\n]+?) has ended\. It (?:said last:|did not say why\.)/.exec(text)?.[1];
