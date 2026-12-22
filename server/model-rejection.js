const REJECTED_RE =
  /invalid parameters for|model not found|cannot run the model|rejected options|unknown option|unsupported model/i;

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
  /usage limit|rate.?limit|resource.?exhausted|overloaded|too many requests|high (?:load|demand)|(?:at|no|over|out of|insufficient|enough|limited) capacity|capacity (?:limit|reached|exceeded|constraint|error)|model (?:provider )?(?:is )?(?:currently |temporarily )?(?:unavailable|unreachable|not available right now)|(?:temporarily|service) unavailable|trouble connecting to the model provider|try again in a few moments|\bhttp (?:429|503|529)\b|\b(?:429|529)\b/i;

/**
 * The model cannot take this turn right now. Sending the same thing later, or
 * to another model, can work.
 * @param {unknown} text
 */
export function isModelUnavailable(text) {
  return !isModelRejection(text) && UNAVAILABLE_RE.test(String(text || ""));
}
