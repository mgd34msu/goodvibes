/** An answer to a question for yes or no: one of them, or Enter alone. Every other line was typed for something else. */
export const isYesNo = (line: string): boolean => /^(y|yes|n|no)?$/i.test(line.trim());

export const isYes = (line: string): boolean => /^(y|yes)$/i.test(line.trim());

/** Said above such a question when it is asked again. */
export const NEEDS_YES_NO = 'This question needs y or n.';
export const GOES_TO_CHAT = `What you typed goes to the chat. ${NEEDS_YES_NO}`;
