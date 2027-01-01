/**
 * Starts, resumes, and retries Personal Agent turns and scheduled jobs.
 *
 * Every agent is a top-level Claude thread on the agent-home T3 server
 * (127.0.0.1:4773, see t3-runtime.js). There is no other runtime.
 *
 * App/web: first preferred-model send, then reconnect twice. A turn stays on
 * the Claude model it started with, unless its caller passes a fallback.
 */

import { withJobRule } from "./job-prompt.js";
import { kindFromPrefix, logSdkResult } from "./usage-log.js";
import {
  createT3LocalAgent,
  interruptT3Thread,
  isLegacyCursorAgentId,
  resumeT3LocalAgent,
  t3OneShotPrompt,
} from "./t3-runtime.js";
import { remapStoredModelSpec, SONNET_MEDIUM_SPEC } from "./claude-models.js";

/**
 * App/web: first preferred-model send, then two reconnects (0s, 2s, 2s).
 */
export const INTERACTIVE_MODEL_DELAYS_MS = [0, 2000, 2000];

/** Scheduled jobs: first attempt, then 3s / 15s / 45s. */
export const BRIEFING_AUTH_DELAYS_MS = [0, 3000, 15000, 45000];

export const INTERACTIVE_FALLBACK_DELAYS_MS = [0, 2000];

/** Chat Working bubble copy while a user-facing turn is in flight. */
export const WORKING_LABEL_DEFAULT = "Working…";
export const WORKING_LABEL_RETRY = "Reconnecting…";
export const WORKING_LABEL_FALLBACK = "Trying another model…";

/**
 * @param {{ isFallback?: boolean, recreate?: boolean }} opts
 */
export function workingLabelForAttempt({ isFallback, recreate }) {
  if (isFallback) return WORKING_LABEL_FALLBACK;
  if (recreate) return WORKING_LABEL_RETRY;
  return WORKING_LABEL_DEFAULT;
}

/** High load after every attempt: wait 5 min three times, then escalate. */
export const CAPACITY_LATER_RETRY_MS = [
  5 * 60 * 1000,
  5 * 60 * 1000,
  5 * 60 * 1000,
  10 * 60 * 1000,
  20 * 60 * 1000,
  40 * 60 * 1000,
  60 * 60 * 1000,
];

/** Same-day follow-ups if a scheduled job still failed after in-process waits. */
export const BRIEFING_LATER_RETRY_MS = CAPACITY_LATER_RETRY_MS;

const AUTH_RE = /authentication error|not logged in|logging out and back in|invalid api key|unauthori[sz]ed|\b401\b/i;

/**
 * T3 runs carry t3Status. Capacity and auth come from that field.
 * An error without it is matched by its text.
 * @param {unknown} err
 * @param {unknown} [result]
 */
export function t3StatusOf(err, result) {
  const fromErr =
    err && typeof err === "object"
      ? /** @type {{ t3Status?: string, name?: string }} */ (err).t3Status ||
        (/** @type {{ name?: string }} */ (err).name === "ThreadNeedsInput"
          ? "needs_input"
          : "")
      : "";
  const fromResult =
    result && typeof result === "object"
      ? /** @type {{ t3Status?: string }} */ (result).t3Status || ""
      : "";
  return String(fromErr || fromResult || "");
}

const CAPACITY_RE =
  /high load|high demand|experiencing high demand|try again in a few moments|resource.?exhausted|overloaded|too many requests|\b429\b|model unavailable|capacity/i;

/**
 * @param {unknown} value
 * @param {string[]} out
 */
function collectText(value, out) {
  if (value == null) return;
  if (typeof value === "string") {
    if (value) out.push(value);
    return;
  }
  if (typeof value !== "object") return;
  const o = /** @type {Record<string, unknown>} */ (value);
  for (const key of [
    "message",
    "code",
    "error",
    "error_code",
    "errorCode",
    "result",
    "status",
    "name",
  ]) {
    const v = o[key];
    if (typeof v === "string" && v) out.push(v);
  }
  if (o.cause && o.cause !== value) collectText(o.cause, out);
}

/**
 * A run left open by a worker that died mid-turn. The next send throws this
 * and is not retryable. The run itself is stale.
 * @param {unknown} err
 */
export function isAgentBusyError(err) {
  if (!err || typeof err !== "object") return false;
  if (/** @type {{ name?: string }} */ (err).name === "AgentBusyError") return true;
  const texts = [];
  collectText(err, texts);
  return /already has active run/i.test(texts.join("\n"));
}

/**
 * Send one turn. On a leftover active run, cancel it and try once more.
 * @param {{
 *   agent: { send: (payload: unknown, opts: object) => Promise<unknown> },
 *   payload: unknown,
 *   sendOpts: object,
 *   agentId?: string,
 *   cancelRuns?: (agentId: string) => Promise<number>,
 * }} opts
 */
export async function sendLocalAgentTurn(opts) {
  const { agent, payload, sendOpts } = opts;
  const agentId = String(opts.agentId || "").trim();
  const cancelRuns = opts.cancelRuns || interruptT3Thread;
  try {
    return await agent.send(payload, sendOpts);
  } catch (err) {
    if (!isAgentBusyError(err) || !agentId) throw err;
    console.warn(`[agent-turns] cancelling stale run on ${agentId}`);
    await cancelRuns(agentId).catch((cancelErr) => {
      console.warn(
        "[agent-turns] cancel stale run",
        cancelErr instanceof Error ? cancelErr.message : cancelErr
      );
    });
    return await agent.send(payload, sendOpts);
  }
}

/**
 * Capacity / high-load failures. Not auth.
 * @param {unknown} err
 * @param {unknown} [result]
 */
export function isCapacityFailure(err, result) {
  const t3Status = t3StatusOf(err, result);
  if (t3Status) return t3Status === "capacity";
  if (
    err &&
    typeof err === "object" &&
    (/** @type {{ status?: number }} */ (err).status === 429 ||
      /** @type {{ code?: unknown }} */ (err).code === 429 ||
      String(/** @type {{ code?: unknown }} */ (err).code || "")
        .toLowerCase()
        .includes("resource_exhausted") ||
      String(/** @type {{ code?: unknown }} */ (err).code || "")
        .toLowerCase()
        .includes("unavailable"))
  ) {
    return true;
  }

  /** @type {string[]} */
  const texts = [];
  collectText(err, texts);
  collectText(result, texts);
  return CAPACITY_RE.test(texts.join("\n"));
}

/**
 * @param {unknown} err
 * @param {unknown} [result]
 * @param {number} [elapsedMs]
 */
export function isAuthFailure(err, result, elapsedMs) {
  const t3Status = t3StatusOf(err, result);
  if (t3Status) return t3Status === "auth";
  if (isCapacityFailure(err, result)) return false;

  if (
    err &&
    typeof err === "object" &&
    (/** @type {{ name?: string }} */ (err).name === "AuthenticationError" ||
      /** @type {{ status?: number }} */ (err).status === 401 ||
      /** @type {{ code?: string }} */ (err).code === "unauthenticated")
  ) {
    return true;
  }

  /** @type {string[]} */
  const texts = [];
  collectText(err, texts);
  collectText(result, texts);
  if (AUTH_RE.test(texts.join("\n"))) return true;

  const status = String(
    result && typeof result === "object"
      ? /** @type {{ status?: unknown }} */ (result).status || ""
      : ""
  ).toLowerCase();
  const body = String(
    result && typeof result === "object"
      ? /** @type {{ result?: unknown }} */ (result).result || ""
      : ""
  ).trim();
  // Auth failures die in ~100–300ms with status=error and no assistant text.
  // wait() often omits error_code, so treat a fast empty error as the same bug.
  if (
    status === "error" &&
    !body &&
    typeof elapsedMs === "number" &&
    elapsedMs >= 0 &&
    elapsedMs < 5000
  ) {
    return true;
  }
  return false;
}

/**
 * Auth, high-load, isRetryable, or a finished run with status=error.
 * @param {unknown} err
 * @param {unknown} [result]
 * @param {number} [elapsedMs]
 */
export function isRetryableFailure(err, result, elapsedMs) {
  const t3Status = t3StatusOf(err, result);
  if (t3Status) return t3Status === "capacity" || t3Status === "auth" || t3Status === "failed";
  if (err && typeof err === "object" && /** @type {{ isRetryable?: boolean }} */ (err).isRetryable === false) {
    return false;
  }
  if (isCapacityFailure(err, result)) return true;
  if (isAuthFailure(err, result, elapsedMs)) return true;
  if (
    err &&
    typeof err === "object" &&
    /** @type {{ isRetryable?: boolean }} */ (err).isRetryable === true
  ) {
    return true;
  }
  if (err && typeof err === "object") {
    const st = /** @type {{ status?: number }} */ (err).status;
    if (st === 429 || st === 502 || st === 503) return true;
  }
  const status = String(
    result && typeof result === "object"
      ? /** @type {{ status?: unknown }} */ (result).status || ""
      : ""
  ).toLowerCase();
  return status === "error";
}

export function sleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, n));
}

/**
 * Sleep in 1s slices so a chat interrupt can cancel a 5–60 min high-load wait.
 * @param {number} ms
 * @param {() => boolean} [shouldAbort]
 * @returns {Promise<boolean>} true if aborted
 */
export async function sleepAbortable(ms, shouldAbort) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return Boolean(shouldAbort?.());
  const end = Date.now() + n;
  while (Date.now() < end) {
    if (shouldAbort?.()) return true;
    await sleep(Math.min(1000, end - Date.now()));
  }
  return Boolean(shouldAbort?.());
}

/**
 * Try `preferredModel` with `delaysMs`, then `fallbackModel` if one is set.
 *
 * @param {object} opts
 * @param {string} opts.prefix
 * @param {{ id: string, params?: { id: string, value: string }[] }} opts.preferredModel
 * @param {number[]} opts.delaysMs
 * @param {{ id: string, params?: { id: string, value: string }[] }|null} [opts.fallbackModel]
 * @param {number[]} [opts.fallbackDelaysMs]
 * @param {number[]} [opts.laterDelaysMs]
 * @param {(seen: { capacityFailed: boolean, isFallback: boolean, result: any }) => boolean} [opts.mayTryAgain]
 *   asked before every attempt after the first, with the last result. False ends here, and the outcome has no answer.
 * @param {(ctx: { model: { id: string, params?: { id: string, value: string }[] }, attempt: number, isFallback: boolean, recreate: boolean }) => Promise<void>} [opts.onBeforeAttempt]
 * @param {(ctx: { waitMs: number, round: number, total: number }) => Promise<void>} [opts.onLaterWait]
 * @param {() => boolean} [opts.shouldAbort]
 * @param {(model: { id: string, params?: { id: string, value: string }[] }) => Promise<any>} opts.run
 */
export async function runWithModelFallback({
  prefix,
  preferredModel,
  delaysMs,
  fallbackModel = null,
  fallbackDelaysMs = INTERACTIVE_FALLBACK_DELAYS_MS,
  laterDelaysMs = CAPACITY_LATER_RETRY_MS,
  mayTryAgain,
  onBeforeAttempt,
  onLaterWait,
  shouldAbort,
  run,
}) {
  /** @type {{ model: { id: string, params?: { id: string, value: string }[] }, delays: number[], fallback: boolean }[]} */
  preferredModel = remapStoredModelSpec(preferredModel);
  fallbackModel = remapStoredModelSpec(fallbackModel);
  const stages = [{ model: preferredModel, delays: delaysMs, fallback: false }];
  if (
    fallbackModel &&
    String(fallbackModel.id) !== String(preferredModel?.id || "")
  ) {
    stages.push({
      model: fallbackModel,
      delays: fallbackDelaysMs,
      fallback: true,
    });
  }

  const laterModel = fallbackModel || preferredModel;
  const laterAttemptDelays =
    fallbackDelaysMs?.length ? fallbackDelaysMs : [0, 2000];

  /** @type {any} */
  let result = null;
  let authFailed = false;
  let capacityFailed = false;
  let elapsedMs = 0;
  let usedFallback = false;
  let model = preferredModel;

  const aborted = () => ({
    result,
    authFailed,
    capacityFailed,
    transientFailed: authFailed || capacityFailed,
    elapsedMs,
    usedFallback,
    model,
    aborted: true,
  });

  /**
   * @param {{ id: string, params?: { id: string, value: string }[] }} currentModel
   * @param {{ isFallback: boolean, recreate: boolean, attempt: number }} meta
   */
  async function tryOnce(currentModel, meta) {
    if (shouldAbort?.()) return { aborted: true };
    if (onBeforeAttempt) {
      await onBeforeAttempt({
        model: currentModel,
        attempt: meta.attempt,
        isFallback: meta.isFallback,
        recreate: meta.recreate,
      });
    }
    if (shouldAbort?.()) return { aborted: true };
    if (meta.delayMs) await sleep(meta.delayMs);
    if (shouldAbort?.()) return { aborted: true };
    const t0 = Date.now();
    try {
      const next = await run(currentModel);
      const took = Date.now() - t0;
      const status = String(next?.status || "").toLowerCase();
      console.log(
        `[${prefix}] agent status=${next?.status || "unknown"} elapsedMs=${took} model=${currentModel.id}`
      );
      if (status === "error") {
        const retryable = isRetryableFailure(null, next, took);
        const capacity = isCapacityFailure(null, next);
        const auth = isAuthFailure(null, next, took);
        if (capacity) {
          logCapacityFailure(
            prefix,
            null,
            next,
            took,
            meta.attempt,
            currentModel
          );
        } else if (auth) {
          logAuthFailure(prefix, null, next, took, meta.attempt);
        }
        return {
          ok: false,
          result: next,
          elapsedMs: took,
          retryable,
          capacity,
          auth,
        };
      }
      return { ok: true, result: next, elapsedMs: took };
    } catch (err) {
      const took = Date.now() - t0;
      const retryable = isRetryableFailure(err, null, took);
      const capacity = isCapacityFailure(err, null);
      const auth = isAuthFailure(err, null, took);
      if (capacity) {
        logCapacityFailure(
          prefix,
          err,
          null,
          took,
          meta.attempt,
          currentModel
        );
      } else if (auth) {
        logAuthFailure(prefix, err, null, took, meta.attempt);
      }
      return {
        ok: false,
        err,
        elapsedMs: took,
        retryable,
        capacity,
        auth,
      };
    }
  }

  function applyFlags(outcome) {
    elapsedMs = outcome.elapsedMs || elapsedMs;
    if (outcome.result !== undefined) result = outcome.result;
    if (outcome.capacity) capacityFailed = true;
    if (outcome.auth) authFailed = true;
  }

  for (let s = 0; s < stages.length; s++) {
    const stage = stages[s];
    const moreStages = s < stages.length - 1;
    for (let i = 0; i < stage.delays.length; i++) {
      if (
        (i > 0 || stage.fallback) &&
        mayTryAgain &&
        !mayTryAgain({ capacityFailed, isFallback: stage.fallback, result })
      ) {
        return { ...aborted(), aborted: false };
      }
      if (shouldAbort?.()) return aborted();
      if (stage.fallback && i === 0) {
        usedFallback = true;
        console.warn(
          `[${prefix}] falling back to ${stage.model.id} after ${delaysMs.length} attempts on ${preferredModel.id}`
        );
      }
      model = stage.model;
      const outcome = await tryOnce(stage.model, {
        isFallback: stage.fallback,
        recreate: i > 0 || stage.fallback,
        attempt: i + 1,
        delayMs: i > 0 ? stage.delays[i] : 0,
      });
      if (outcome.aborted) return aborted();
      applyFlags(outcome);
      if (outcome.ok) {
        return {
          result: outcome.result,
          authFailed: false,
          capacityFailed: false,
          transientFailed: false,
          elapsedMs,
          usedFallback,
          model: stage.model,
          aborted: false,
        };
      }
      const moreInStage = i < stage.delays.length - 1;
      if (outcome.retryable && (moreInStage || moreStages)) continue;
      if (outcome.err && !(outcome.retryable && outcome.capacity && laterDelaysMs.length)) {
        throw outcome.err;
      }
      if (!outcome.retryable) {
        return {
          result,
          authFailed,
          capacityFailed,
          transientFailed: authFailed || capacityFailed,
          elapsedMs,
          usedFallback,
          model: stage.model,
          aborted: false,
        };
      }
    }
  }

  const laterIsFallback = Boolean(
    fallbackModel && String(fallbackModel.id) !== String(preferredModel?.id || "")
  );
  if (capacityFailed && laterDelaysMs.length && laterModel) {
    if (laterIsFallback) usedFallback = true;
    for (let r = 0; r < laterDelaysMs.length; r++) {
      const waitMs = laterDelaysMs[r];
      console.warn(
        `[${prefix}] high load on ${laterModel.id}; waiting ${Math.round(waitMs / 60000)} min before retry ${r + 1}/${laterDelaysMs.length}`
      );
      if (onLaterWait) {
        await onLaterWait({
          waitMs,
          round: r + 1,
          total: laterDelaysMs.length,
        });
      }
      if (await sleepAbortable(waitMs, shouldAbort)) return aborted();
      for (let i = 0; i < laterAttemptDelays.length; i++) {
        model = laterModel;
        const outcome = await tryOnce(laterModel, {
          isFallback: laterIsFallback,
          recreate: true,
          attempt: i + 1,
          delayMs: i > 0 ? laterAttemptDelays[i] : 0,
        });
        if (outcome.aborted) return aborted();
        applyFlags(outcome);
        if (outcome.ok) {
          return {
            result: outcome.result,
            authFailed: false,
            capacityFailed: false,
            transientFailed: false,
            elapsedMs,
            usedFallback: laterIsFallback,
            model: laterModel,
            aborted: false,
          };
        }
        const moreInRound = i < laterAttemptDelays.length - 1;
        const moreRounds = r < laterDelaysMs.length - 1;
        if (outcome.retryable && (moreInRound || moreRounds)) continue;
        if (outcome.err && !outcome.retryable) throw outcome.err;
      }
    }
  }

  if (result == null && authFailed === false && capacityFailed === false) {
    /* stages produced neither a result nor flags — should not happen */
  }

  return {
    result,
    authFailed,
    capacityFailed,
    transientFailed: authFailed || capacityFailed,
    elapsedMs,
    usedFallback,
    model,
    aborted: false,
  };
}

/**
 * One-shot prompt with scheduled-job retries. A job stays on its preferred
 * Claude model unless it passes a fallback.
 *
 * @param {object} opts
 * @param {string} opts.prefix
 * @param {string} [opts.prompt]
 * @param {{ id: string, params?: { id: string, value: string }[] }} [opts.model]
 * @param {string} [opts.cwd]
 * @param {number[]} [opts.delaysMs]
 * @param {{ id: string, params?: { id: string, value: string }[] }|null} [opts.fallbackModel]
 * @param {number[]} [opts.fallbackDelaysMs]
 * @param {number[]} [opts.laterDelaysMs]
 * @param {(model: { id: string, params?: { id: string, value: string }[] }) => Promise<any>} [opts.promptFn] runs the prompt in place of T3, for a test
 * @param {boolean} [opts.strictModel] say when a run failed on a usage limit, so capacityFailed is set
 * @param {(threadId: string) => void} [opts.onThread] called with each attempt's thread before its prompt is sent
 * @param {false|{ person?: string, kind?: string, threadId?: string, prompt?: string, chat?: { id: string } }} [opts.usage]
 * @returns {Promise<{
 *   result: any,
 *   authFailed: boolean,
 *   capacityFailed: boolean,
 *   transientFailed: boolean,
 *   elapsedMs: number,
 *   usedFallback: boolean,
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   aborted: boolean,
 * }>}
 */
export async function promptWithAuthRetry({
  prefix,
  prompt: jobPrompt,
  model,
  cwd,
  delaysMs,
  fallbackModel,
  fallbackDelaysMs,
  laterDelaysMs,
  promptFn,
  strictModel,
  onThread,
  usage,
}) {
  const startedAt = new Date().toISOString();
  const prompt = withJobRule(jobPrompt);
  const kind = (usage && usage.kind) || kindFromPrefix(prefix);
  const preferred = remapStoredModelSpec(model || SONNET_MEDIUM_SPEC);

  const runPrompt =
    promptFn ||
    ((currentModel) =>
      t3OneShotPrompt(prompt, {
        model: currentModel,
        cwd,
        person: (usage && usage.person) || "Yan",
        job: kind,
        chat: (usage && usage.chat) || undefined,
        strictModel,
        onThread,
      }));

  const outcome = await runWithModelFallback({
    prefix,
    preferredModel: preferred,
    delaysMs: delaysMs ?? BRIEFING_AUTH_DELAYS_MS,
    fallbackModel,
    fallbackDelaysMs,
    laterDelaysMs: laterDelaysMs ?? CAPACITY_LATER_RETRY_MS,
    run: runPrompt,
  });
  if (usage !== false && prefix !== "test") {
    try {
      const note = usage && typeof usage === "object" ? usage : {};
      await logSdkResult({
        person: note.person || "Yan",
        kind,
        threadId: note.threadId || "",
        prompt: note.prompt != null ? note.prompt : prompt,
        model: outcome.model,
        result: outcome.aborted ? null : outcome.result,
        startedAt,
        repo: "yanylevin-agents",
      });
    } catch (err) {
      console.error("[usage] sdk log failed", err);
    }
  }
  return outcome;
}

/**
 * Same-day follow-ups after a job's sign-in failed. Does not restart Express.
 * The `run` callback should skip if the job already succeeded.
 *
 * @param {object} opts
 * @param {string} opts.prefix
 * @param {(opts: { dateKey: string }) => Promise<unknown>} opts.run
 * @param {number[]} [opts.delaysMs]
 */
export function createLaterAuthRetry({
  prefix,
  run,
  delaysMs = BRIEFING_LATER_RETRY_MS,
}) {
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let attempt = 0;

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    attempt = 0;
  }

  /**
   * @param {string} dateKey
   */
  function schedule(dateKey) {
    if (attempt >= delaysMs.length) {
      console.error(
        `[${prefix}] giving up same-day retries for ${dateKey}`
      );
      return;
    }
    if (timer) clearTimeout(timer);
    const wait = delaysMs[attempt];
    attempt += 1;
    console.log(
      `[${prefix}] retry ${attempt}/${delaysMs.length} for ${dateKey} in ${Math.round(wait / 60000)} min`
    );
    timer = setTimeout(() => {
      timer = null;
      Promise.resolve(run({ dateKey })).catch((err) => {
        console.error(`[${prefix}] later auth retry failed`, err);
        schedule(dateKey);
      });
    }, wait);
  }

  return {
    schedule,
    clear,
    get attempt() {
      return attempt;
    },
  };
}

/**
 * wait() often returns an error object. String() becomes "[object Object]".
 * @param {unknown} value
 */
export function formatLogValue(value) {
  if (value == null || value === "") return "";
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message || value.name || "";
  try {
    const json = JSON.stringify(value);
    if (json && json !== "{}") return json;
  } catch {
    /* ignore */
  }
  const s = String(value);
  return s === "[object Object]" ? "" : s;
}

export function logAuthFailure(prefix, err, result, elapsedMs, attempt) {
  const status =
    result && typeof result === "object"
      ? /** @type {{ status?: unknown }} */ (result).status
      : undefined;
  const errorCode =
    result && typeof result === "object"
      ? /** @type {{ error?: unknown, error_code?: unknown, errorCode?: unknown }} */ (
          result
        ).error_code ||
        /** @type {{ errorCode?: unknown }} */ (result).errorCode ||
        /** @type {{ error?: unknown }} */ (result).error
      : undefined;
  const msg = err instanceof Error ? err.message : err ? formatLogValue(err) : "";
  const errorText = formatLogValue(errorCode);
  console.warn(
    `[${prefix}] auth failure attempt=${attempt ?? 1}` +
      (elapsedMs != null ? ` elapsedMs=${elapsedMs}` : "") +
      (status ? ` status=${status}` : "") +
      (errorText ? ` error=${errorText}` : "") +
      (msg ? ` thrown=${msg}` : "")
  );
}

/**
 * @param {string} prefix
 * @param {unknown} err
 * @param {unknown} [result]
 * @param {number} [elapsedMs]
 * @param {number} [attempt]
 * @param {{ id?: string }} [model]
 */
export function logCapacityFailure(
  prefix,
  err,
  result,
  elapsedMs,
  attempt,
  model
) {
  const msg = err instanceof Error ? err.message : err ? formatLogValue(err) : "";
  const body =
    result && typeof result === "object"
      ? formatLogValue(
          /** @type {{ result?: unknown, error?: unknown, error_code?: unknown }} */ (
            result
          ).error_code ||
            /** @type {{ error?: unknown }} */ (result).error ||
            /** @type {{ result?: unknown }} */ (result).result ||
            ""
        )
      : "";
  console.warn(
    `[${prefix}] capacity failure attempt=${attempt ?? 1}` +
      (model?.id ? ` model=${model.id}` : "") +
      (elapsedMs != null ? ` elapsedMs=${elapsedMs}` : "") +
      (body ? ` error=${body}` : "") +
      (msg ? ` thrown=${msg}` : "")
  );
}

/** @type {((opts: object) => Promise<any>)|null} */
let agentFactoryForTests = null;

/**
 * Hand out fake agents in place of T3 threads.
 * @param {((opts: object) => Promise<any>)|null} fn
 */
export function setLocalAgentFactoryForTests(fn) {
  agentFactoryForTests = fn;
}

/**
 * @param {unknown} agent
 */
export async function disposeLocalAgent(agent) {
  if (!agent || typeof agent !== "object") return;
  const a = /** @type {{ [key: symbol]: unknown, close?: Function }} */ (agent);
  try {
    if (typeof a[Symbol.asyncDispose] === "function") {
      await a[Symbol.asyncDispose]();
    } else if (typeof a.close === "function") {
      await a.close();
    }
  } catch {
    /* ignore */
  }
}

/**
 * @param {{
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 *   role?: string,
 * }} opts
 */
export async function createLocalAgent({ model, cwd, role }) {
  const spec = remapStoredModelSpec(model);
  if (agentFactoryForTests) return agentFactoryForTests({ model: spec, cwd, role });
  return createT3LocalAgent({ model: spec, cwd });
}

/**
 * Resume a saved agent by id. An id from before T3 has no thread to resume,
 * so the caller starts a new agent and replays the transcript.
 * @param {{
 *   agentId: string,
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 *   role?: string,
 * }} opts
 */
export async function resumeLocalAgent({ agentId, model, cwd, role }) {
  if (typeof agentId !== "string" || !agentId.trim()) {
    throw new Error("agentId is required");
  }
  const spec = remapStoredModelSpec(model);
  if (agentFactoryForTests) return agentFactoryForTests({ agentId, model: spec, cwd, role });
  if (isLegacyCursorAgentId(agentId)) {
    throw new Error(`resume failed for ${agentId}`);
  }
  return resumeT3LocalAgent({ agentId, model: spec, cwd });
}

/**
 * Dispose only the caller's failing agent, then create a fresh one.
 * Other chats keep their agents.
 * @param {{
 *   model: { id: string, params?: { id: string, value: string }[] },
 *   cwd: string,
 *   attach?: (agent: any) => void,
 *   previous?: unknown,
 *   role?: string,
 * }} opts
 */
export async function recreateLocalAgent({ model, cwd, attach, previous, role }) {
  await disposeLocalAgent(previous);
  const agent = await createLocalAgent({ model, cwd, role });
  attach?.(agent);
  return agent;
}
