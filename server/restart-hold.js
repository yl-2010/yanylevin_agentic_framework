/**
 * Work the agent worker has accepted that no chat shows as running yet, such
 * as a mention that is saved as seen while its agent still starts. The idle
 * restart waits for it. Nothing here outlives the process.
 */

/** @type {Set<object>} */
const held = new Set();

/**
 * Run this, and let no idle restart in from the moment it calls `hold` until
 * it settles. Call `hold` before the first write that makes the work look done.
 * @template T
 * @param {(hold: () => void) => Promise<T>|T} run
 * @returns {Promise<T>}
 */
export async function holdingRestart(run) {
  const mark = {};
  try {
    return await run(() => held.add(mark));
  } finally {
    held.delete(mark);
  }
}

export function restartHolds() {
  return held.size;
}
