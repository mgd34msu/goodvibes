/** What is said when an outside program is gone although it is still needed: the same for every program. */

/** `said` is what the program wrote last. More than one line of it begins below the sentence. */
export const saidLast = (said: string): string =>
  (said ? `It said last:${said.includes('\n') ? '\n' : ' '}${said}` : 'It did not say why.');

export const programEnded = (name: string, said: string): string => `${name} has ended. ${saidLast(said)}`;

/** The name of the program, if a text is that sentence: for where only the text of an error arrives. */
export const endedProgram = (text: string): string | undefined =>
  /^([^\n]+?) has ended\. It (?:said last:|did not say why\.)/.exec(text)?.[1];
