/**
 * What an error says when macOS refuses a permission.
 * @param {string} step what to do about it, such as "turn it on in System Settings"
 */
export function permissionHelp(step) {
  return `Fix it yourself: ${step} (personal-computer skill).`;
}
