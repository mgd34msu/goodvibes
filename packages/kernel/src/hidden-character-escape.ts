import type { ApprovalRecord } from '@goodvibes/contracts';

/**
 * Characters that can't be seen, or that make what stands beside them disappear or read the other way round in a terminal
 * or a browser. Two of them also join emojis and letters, so those count only beside plain letters and signs.
 */
const UNSEEN = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\xad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]|\r(?!\n)|(?<=[!-~])[\u200c\u200d]|[\u200c\u200d](?=[!-~])/gu;

/** The signs Unicode has for the control characters, such as ␛; the others by their number. */
function nameOf(unseen: string): string {
  const code = unseen.codePointAt(0)!;
  if (code < 0x20) return String.fromCharCode(0x2400 + code);
  return code === 0x7f ? '\u2421' : `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
}

export const withUnseenNamed = (text: string): string => text.replace(UNSEEN, nameOf);

/** A question as it is shown everywhere: whoever answers it sees all that is in the command, the paths and the texts. */
export function withNothingHidden(approval: ApprovalRecord): ApprovalRecord {
  const { summary, detail, change, folder, reason, covers, deletes, detectedDestinations, questions } = approval;
  const shown = withUnseenNamed;
  return {
    ...approval,
    summary: shown(summary),
    ...(detail !== undefined ? { detail: shown(detail) } : {}),
    ...(change ? { change: { ...change, text: shown(change.text), ...(change.path !== undefined ? { path: shown(change.path) } : {}) } } : {}),
    ...(folder !== undefined ? { folder: shown(folder) } : {}),
    ...(reason !== undefined ? { reason: shown(reason) } : {}),
    ...(covers !== undefined ? { covers: shown(covers) } : {}),
    ...(deletes ? { deletes: deletes.map(shown) } : {}),
    ...(detectedDestinations ? { detectedDestinations: detectedDestinations.map(shown) } : {}),
    ...(questions ? {
      questions: questions.map((question) => ({
        ...question,
        ...(question.header !== undefined ? { header: shown(question.header) } : {}),
        question: shown(question.question),
        options: question.options.map(({ label, description }) => ({ label: shown(label), ...(description !== undefined ? { description: shown(description) } : {}) })),
      })),
    } : {}),
  };
}
