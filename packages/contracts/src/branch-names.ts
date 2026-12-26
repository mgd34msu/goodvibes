/** Nothing of this may be in the name of a branch. */
const NOT_IN_NAMES = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|\.lock\/|^[-./]|\/$|\.$|\.lock$/;

/** Whether Git takes this as the name of a branch: letters of any language and most other characters are fine. */
export const isBranchName = (name: string): boolean => name !== '' && name !== '@' && name !== 'HEAD' && !NOT_IN_NAMES.test(name);

/** What someone has typed as the name of a new branch, with `-` for what can't be in one. */
export const toBranchName = (text: string): string =>
  text.trim().replace(/[\x00-\x20\x7f~^:?*[\\]+/g, '-').replace(/^[-./]+|\/+$/g, '');
