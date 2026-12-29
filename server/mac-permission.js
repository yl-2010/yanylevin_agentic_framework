/**
 * What an error says when macOS refuses a permission. The same commands run for
 * the owner's agents and for a guest's, and the code cannot tell which one reads
 * the error, so the text names who may act.
 * @param {string} step what to do about it, such as "turn it on in System Settings"
 */
export function permissionHelp(step) {
  return `The owner of this Mac has to ${step}.`;
}
