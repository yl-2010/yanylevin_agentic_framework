const REJECTED_RE =
  /invalid parameters for|model not found|cannot run the model|rejected options|unknown option|unsupported model/i;

/**
 * The runtime's own words for a model or setting it will not run.
 * @param {unknown} text
 */
export function isModelRejection(text) {
  return REJECTED_RE.test(String(text || ""));
}
