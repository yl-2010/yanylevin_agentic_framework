const REJECTED_RE =
  /invalid parameters for|model not found|cannot run the model|rejected options|unknown option|unsupported model|issue with the selected model|does not support this model/i;

/**
 * The runtime's own words for a model or setting it will not run.
 * @param {unknown} text
 */
export function isModelRejection(text) {
  return REJECTED_RE.test(String(text || ""));
}

/**
 * A provider that is full, limited or down. These are the runtime's error
 * lines, never the model's own words, but "capacity" alone is still too loose.
 */
const UNAVAILABLE_RE =
  /usage limit|rate.?limit|resource.?exhausted|overloaded|too many requests|high (?:load|demand)|(?:at|no|over|out of|insufficient|enough|limited) capacity|capacity (?:limit|reached|exceeded|constraint|error)|model (?:provider )?(?:is )?(?:currently |temporarily )?(?:unavailable|unreachable|not available right now)|(?:temporarily|service) unavailable|trouble connecting to the model provider|try again in a few moments|\bhttp (?:429|503|529)\b|\b(?:429|529)\b|you['’]ve (?:hit|reached) your\b.*\b(?:limit|cap)\b|out of (?:extra usage|usage credits)|temporarily limiting requests|repeated api errors|api error: (?:5\d\d\b|connection|unable to connect|request timed out)/i;

/**
 * The model cannot take this turn right now. Sending the same thing later, or
 * to another model, can work.
 * @param {unknown} text
 */
export function isModelUnavailable(text) {
  return !isModelRejection(text) && UNAVAILABLE_RE.test(String(text || ""));
}

/**
 * Too busy for a moment, not limited. Claude Code gives up on this after about
 * two seconds. It keeps asking for minutes on the other kinds.
 * @param {unknown} text
 */
export function isModelOverloaded(text) {
  return /overloaded|high (?:load|demand)|\b529\b/i.test(String(text || ""));
}

/**
 * Claude Code's own line when Claude's safeguard stopped a request. Only trust
 * this on a run that failed. A model can quote such a line.
 * @param {unknown} text
 */
export function isSafeguardStop(text) {
  return /\bsafeguards flagged\b/i.test(String(text || ""));
}

const ERROR_LINE_RE =
  /^\s*(?:api error\b|repeated \d+ |you['’]ve (?:hit|reached) your\b.*\b(?:limit|cap)\b|you['’]re out of (?:extra usage|usage credits)|claude (?:ai )?usage limit|credit balance is too low|server is temporarily limiting|(?:claude )?\w+ is experiencing high load|request rejected \(\d+\)|there['’]s an issue with the selected model)/i;

/**
 * Claude Code writes a failed request into the chat as if the model had said
 * it, for example "You've hit your limit · resets 3pm" or "API Error: 529 …".
 * Only trust this on a run that failed. A model can quote such a line.
 * @param {unknown} text
 */
export function isProviderErrorLine(text) {
  return ERROR_LINE_RE.test(String(text || ""));
}
