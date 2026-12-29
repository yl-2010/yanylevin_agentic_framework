/**
 * The timer callback of a mention poller. One poll at a time, the first one
 * after a start included. Two at once each read the seen list before the other
 * writes it, and then both start the same mention.
 * @param {() => Promise<unknown>} poll
 * @param {string} label
 */
export function mentionTick(poll, label) {
  /** @type {Promise<void>|null} */
  let running = null;
  return () => {
    running ||= poll()
      .then(() => {}, (err) => console.error(`[${label}] poll`, err))
      .finally(() => {
        running = null;
      });
    return running;
  };
}
