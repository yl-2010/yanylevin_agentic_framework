/**
 * When the scheduled agents start, for the tree on /dashboard. These are the
 * schedulers' own readers of meta.json, so the tree shows what will happen.
 * The names are the ones in dashboard/agents.js.
 */

import {
  brainProjectionHm,
  briefingNow,
  chatTitleRefreshHm,
  compileHm,
  contextSynthesisHm,
  lifeStateCleanupHm,
  nightlyAgentsHm,
  readBriefingMeta,
  resolveBriefingTimezone,
} from "./daily-briefing-agent.js";
import { urgentFixHm } from "./urgent-fix-agent.js";

/** @param {object} [meta] */
export async function agentClocks(meta) {
  const from = meta || (await readBriefingMeta());
  return {
    timezone: resolveBriefingTimezone(from, briefingNow(from).dateKey),
    clocks: {
      nightly: nightlyAgentsHm(from),
      titles: chatTitleRefreshHm(from),
      cleanup: lifeStateCleanupHm(from),
      synthesis: contextSynthesisHm(from),
      brain: brainProjectionHm(from),
      urgentFix: urgentFixHm(from),
      briefing: compileHm(from),
    },
  };
}
