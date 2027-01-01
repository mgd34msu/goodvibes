import type { ApprovalRecord } from '@goodvibes/contracts';

/**
 * Characters that can't be seen, or that make what stands beside them disappear or read the other way round in a terminal
 * or a browser. Some of them also have a use, so those don't count where they have it.
 */
const UNSEEN = new RegExp([
  // Control characters, line ends that only some programs know, and the empty Braille sign.
  /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u2800\ufff9-\ufffb]|\r(?!\n)/u,
  // All that Unicode says is not to be drawn, without those that follow here.
  /(?![\u180b-\u180d\u180f\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}])\p{Default_Ignorable_Code_Point}/u,
  // These two join or part emojis and letters of other scripts, one at a time.
  /(?<=^|[\s!-~\u200c\u200d])[\u200c\u200d]|[\u200c\u200d](?=[!-~\u200c\u200d])/u,
  // These choose how the sign before them is drawn. (Looking back at a `\p` finds nothing above U+FFFF in Bun 1.3.14, at
  // what is not `\P` it does.) Mongolian letters,
  /(?<!\p{Script=Mongolian})[\u180b-\u180d\u180f]/u,
  // Chinese characters,
  /(?<![^\P{Unified_Ideograph}])[\ufe00-\ufe02\u{e0100}-\u{e01ef}]|[\ufe03-\ufe0d]/u,
  // and emojis. A digit takes them only as a part of a key such as 1️⃣.
  /(?<![^\P{Emoji}#*0-9])(?!(?<=[#*0-9])[\ufe0e\ufe0f]\u20e3)[\ufe0e\ufe0f]/u,
].map(({ source }) => source).join('|'), 'gu');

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
