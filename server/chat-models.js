/**
 * The model selector in the web and app chat: who may pick what, what a
 * choice means to the runtime, and what a message costs.
 *
 * The clients only draw this. The agent worker decides, and it is the only
 * process that writes the limits file. The contract is docs/CHAT_MODELS.md.
 *
 * Counts and their sizes come from the @agent limits in guest-agent.js, one
 * command per model, under the platform name "jype".
 */

import { createHash, randomUUID } from "node:crypto";
import {
  claudeEffortFromParams,
  claudeHasFastParam,
  claudeModelSpec,
  FABLE_HIGH_SPEC,
  HAIKU_MEDIUM_SPEC,
  OPUS_56_HIGH_SPEC,
  remapStoredModelSpec,
  SONNET_MEDIUM_SPEC,
} from "./claude-models.js";
import {
  counterFor,
  creditsPathFor,
  dayKey,
  formatRetryAt,
  GUEST_LIMITS_PATH,
  GUEST_TZ,
  guestCredits,
  loadLimitState,
  mentionLimitFor,
  saveLimitState,
  settleCharge,
  takeGuestSlotNow,
  withLimitState,
} from "./guest-agent.js";
import { canonicalizeEmail, isFullAccessEmail, isJypeAccessEmail } from "./identity.js";
import { jypeMember } from "./jype.js";
import { zonedLocalToUtc } from "./local-clock.js";
import { refundLostCredits } from "./usage-credits.js";
import { personFromEmail } from "./usage-log.js";

/** @typedef {"haiku"|"sonnet"|"opus"|"fable"} ModelKey */
/** @typedef {{ model: ModelKey, effort: string, fast: boolean }} ModelChoice */
/** @typedef {{ capped: boolean, models: ModelKey[], efforts: string[], fast: boolean, start: ModelChoice }} ChatPolicy */
/**
 * One app message on its way to an answer. The object follows the message
 * through the queue, and to the thread a router hands it to.
 * @typedef {{
 *   email: string,
 *   person: string,
 *   choice: ModelChoice,
 *   spec: { id: string, params: { id: string, value: string }[] }|null,
 *   chargeId: string,
 *   capped: boolean,
 *   statePath?: string,
 *   settled?: boolean,
 *   heard?: boolean,
 *   onFallback?: boolean,
 *   handedOff?: boolean,
 *   routerDone?: boolean,
 * }} AppTurn
 */

/** Display order. The mention command is the one whose limit the model uses. */
const MODELS = {
  haiku: { command: "agent", spec: HAIKU_MEDIUM_SPEC },
  sonnet: { command: "agent+", spec: SONNET_MEDIUM_SPEC },
  opus: { command: "agent!", spec: OPUS_56_HIGH_SPEC },
  fable: { command: "agent$", spec: FABLE_HIGH_SPEC },
};
/** @type {ModelKey[]} */
const MODEL_KEYS = /** @type {any} */ (Object.keys(MODELS));

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_NAMES = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };

const PLATFORM = "jype";

/**
 * Whether the selector offers Fast. Off because Claude ignores Fast while extra
 * usage is off on the account, and runs at normal speed. Set this to true once
 * extra usage is on. See "Fast" in docs/CHAT_MODELS.md.
 */
export const OFFER_FAST = false;

/** @type {ChatPolicy} */
const FULL_POLICY = {
  capped: false,
  models: ["sonnet", "opus", "fable"],
  efforts: EFFORTS,
  fast: true,
  start: { model: "opus", effort: "high", fast: false },
};
/** @type {ChatPolicy} */
const CAPPED_POLICY = {
  ...FULL_POLICY,
  capped: true,
};

/**
 * What this person may pick. null has no selector.
 * @param {string} email
 * @returns {ChatPolicy|null}
 */
export function chatModelPolicy(email) {
  if (isFullAccessEmail(email)) return FULL_POLICY;
  if (isJypeAccessEmail(email)) return CAPPED_POLICY;
  return null;
}

/** The counter this person's app messages go on. Same key as their mentions. */
function limitSlug(email) {
  return String(jypeMember(email)?.slug || canonicalizeEmail(email));
}

/** @param {ModelKey} key */
function modelLabel(key) {
  const [, family, ...version] = MODELS[key].spec.id.split("-");
  return {
    name: family.charAt(0).toUpperCase() + family.slice(1),
    version: version.join("."),
  };
}

/** @param {ModelKey} key */
function fullName(key) {
  const { name, version } = modelLabel(key);
  return `${name} ${version}`;
}

/** "Opus 5.6, High" @param {ModelChoice} choice */
export function choiceLabel(choice) {
  return `${fullName(choice.model)}, ${EFFORT_NAMES[choice.effort] || choice.effort}${choice.fast ? ", Fast" : ""}`;
}

/**
 * A person as a short id that is safe to send to everyone in a shared chat.
 * @param {string} email
 */
export function senderKey(email) {
  return createHash("sha256").update(canonicalizeEmail(email)).digest("hex").slice(0, 12);
}

/** Every choice read or received passes here, so an old Fast is dropped too. @param {ModelKey} key */
function hasFast(key) {
  return OFFER_FAST && claudeHasFastParam(MODELS[key].spec.id);
}

/** The setting names each model accepts. @param {ModelChoice} choice */
export function specForChoice(choice) {
  const spec = claudeModelSpec(MODELS[choice.model].spec.id, choice.effort);
  if (choice.fast) {
    spec.params = spec.params.map((p) => (p.id === "fast" ? { id: "fast", value: "true" } : p));
  }
  return spec;
}

/**
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} spec
 * @returns {ModelChoice|null}
 */
export function choiceFromSpec(spec) {
  const now = remapStoredModelSpec(spec);
  const key = MODEL_KEYS.find((k) => MODELS[k].spec.id === now?.id);
  if (!key) return null;
  const params = now?.params || [];
  const effort = claudeEffortFromParams(params) || claudeEffortFromParams(MODELS[key].spec.params);
  return { model: key, effort, fast: hasFast(key) && params.some((p) => p.id === "fast" && p.value === "true") };
}

/** @param {unknown} raw @returns {ModelChoice|null} */
function storedChoice(raw) {
  const row = /** @type {any} */ (raw);
  if (!row || typeof row !== "object") return null;
  if (!Object.hasOwn(MODELS, row.model) || !EFFORTS.includes(row.effort)) return null;
  return { model: row.model, effort: row.effort, fast: row.fast === true && hasFast(row.model) };
}

/** The models and levels a scheduled agent may use: all of them. For tool schemas and errors. */
export const SCHEDULE_MODELS = [...MODEL_KEYS];
export const SCHEDULE_EFFORTS = [...EFFORTS];

/**
 * The model of a scheduled agent, from whoever schedules or changes it. The
 * agent picks, so no person's list or limit applies. null when none was named.
 * @param {{ model?: unknown, effort?: unknown, fast?: unknown }|null|undefined} raw
 * @param {ModelChoice} [base] what a missing model or effort means
 * @returns {ModelChoice|null}
 */
export function scheduleChoice(raw, base = { model: "sonnet", effort: "medium", fast: false }) {
  const name = String(raw?.model ?? "").trim().toLowerCase();
  const level = String(raw?.effort ?? "").trim().toLowerCase();
  const askedFast = raw?.fast === true || raw?.fast === "true";
  if (!name && !level && raw?.fast == null) return null;
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  const model = name ? MODEL_KEYS.find((key) => key === name || MODELS[key].spec.id === name) : base.model;
  if (!model) throw bad(`Unknown model "${name}". Use one of: ${MODEL_KEYS.join(", ")}.`);
  const effort =
    level || (model === base.model ? base.effort : claudeEffortFromParams(MODELS[model].spec.params));
  if (!EFFORTS.includes(effort)) throw bad(`Unknown effort "${level}". Use one of: ${EFFORTS.join(", ")}.`);
  if (askedFast && !hasFast(model)) throw bad(`Fast is not available on ${fullName(model)}.`);
  const fast = raw?.fast == null ? base.fast && hasFast(model) : askedFast;
  return { model, effort, fast };
}

/** A choice as the one line a scheduled agent and its chat file keep, such as "haiku:low". @param {ModelChoice} choice */
export function choiceToLock(choice) {
  return `${choice.model}:${choice.effort}${choice.fast ? ":fast" : ""}`;
}

/** @param {unknown} lock @returns {ModelChoice|null} null when it is not such a line */
export function choiceFromLock(lock) {
  const [model, effort, fast, ...rest] = String(lock || "").split(":");
  if (rest.length || (fast != null && fast !== "fast")) return null;
  return storedChoice({ model, effort, fast: fast === "fast" });
}

/** @param {string} message */
function notAllowed(message) {
  return Object.assign(new Error(message), { status: 403, code: "model_not_allowed" });
}

/**
 * A `modelChoice` from a request. null when it carried none.
 * @param {unknown} raw
 * @param {ChatPolicy} policy
 * @param {ModelKey[]} models
 * @returns {ModelChoice|null}
 */
function requestedChoice(raw, policy, models) {
  if (raw == null) return null;
  const row = /** @type {any} */ (raw);
  const key = typeof row === "object" ? String(row.model || "") : "";
  if (!models.includes(/** @type {ModelKey} */ (key))) {
    throw notAllowed("That model is not available to you in this chat.");
  }
  const model = /** @type {ModelKey} */ (key);
  const effort = String(row.effort || claudeEffortFromParams(MODELS[model].spec.params));
  if (!policy.efforts.includes(effort)) {
    throw notAllowed("That reasoning level is not available to you.");
  }
  // Where Fast is not offered there is nothing to turn on, so a leftover true is dropped.
  const fast = row.fast === true && hasFast(model);
  if (fast && !policy.fast) throw notAllowed("Fast is not available to you.");
  return { model, effort, fast };
}

/**
 * The models, the choice in force and the choice asked for, for one person in
 * one chat.
 * @param {{
 *   email: string,
 *   saved?: unknown,
 *   ownSpec?: object|null,
 *   asked?: unknown,
 *   statePath?: string,
 * }} opts saved: their last sent choice here. ownSpec: what the chat runs on
 *   when nobody picks, such as the model of the mention that started it.
 */
export function resolveChoice({ email, saved, ownSpec, asked, statePath }) {
  const policy = chatModelPolicy(email);
  if (!policy) return null;
  // A capped person starts on their own default in every chat. Someone else's
  // Fable chat must not spend theirs.
  const own = policy.capped ? null : choiceFromSpec(ownSpec);
  const credits = policy.capped ? guestCredits(limitSlug(email), "", statePath) : null;
  // A chat that already runs on a model outside the list keeps it selectable.
  const models = MODEL_KEYS.filter(
    (key) =>
      (policy.models.includes(key) || own?.model === key) &&
      !(credits && limitFor(email, key).kind === "blocked" && !credits[MODELS[key].command])
  );
  const requested = requestedChoice(asked, policy, models);
  let kept = storedChoice(saved);
  if (
    kept &&
    (!models.includes(kept.model) || !policy.efforts.includes(kept.effort) || (kept.fast && !policy.fast))
  ) {
    kept = null;
  }
  return {
    policy,
    models,
    /** They picked it, now or earlier in this chat. */
    picked: requested || kept,
    current: requested || kept || own || policy.start,
  };
}

/** @param {string} email @param {ModelKey} key */
function limitFor(email, key) {
  return mentionLimitFor(limitSlug(email), "", MODELS[key].command);
}

/** When a used-up limit opens again: the next Pacific hour, or Pacific midnight. */
export function limitResetAt(kind, now) {
  if (kind === "hourly") {
    const hour = 60 * 60 * 1000;
    return new Date((Math.floor(now.getTime() / hour) + 1) * hour).toISOString();
  }
  const [y, m, d] = dayKey(now).split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return zonedLocalToUtc(next, "00:00", GUEST_TZ).toISOString();
}

/** @param {ModelKey} key @param {string} kind @param {Date} now */
function limitError(key, kind, now) {
  const when =
    kind === "hourly" ? `this hour. Try again at ${formatRetryAt(now)}` : "today. Try again tomorrow";
  return Object.assign(
    new Error(`You have reached your ${fullName(key)} limit for ${when}, or pick another model.`),
    { status: 429, code: "model_limit", model: key, resetAt: limitResetAt(kind, now) }
  );
}

/**
 * Used up means nothing left at all: the limit is reached and no credit pays.
 * @param {any} state
 * @param {string} email
 * @param {ModelKey} key
 * @param {Date} now
 * @param {Record<string, number>} credits
 */
function limitStatus(state, email, key, now, credits) {
  const limit = limitFor(email, key);
  const counter = counterFor(limit.kind, MODELS[key].command, now);
  if (!counter) return { limited: false, resetAt: null, kind: limit.kind };
  const row = state[PLATFORM]?.[limitSlug(email)] || {};
  const used = row[counter.keyField] === counter.window ? Number(row[counter.countField]) || 0 : 0;
  const limited = used >= limit.n && !credits[MODELS[key].command];
  return { limited, resetAt: limited ? limitResetAt(limit.kind, now) : null, kind: limit.kind };
}

/**
 * GET /agent/model-options.
 * @param {{ email: string, saved?: unknown, ownSpec?: object|null, pinned?: boolean, now?: Date, statePath?: string }} opts
 *   pinned: this chat has one fixed model, so there is nothing to pick.
 */
export async function modelOptions({ email, saved, ownSpec, pinned, now = new Date(), statePath = GUEST_LIMITS_PATH }) {
  const me = senderKey(email);
  const found = resolveChoice({ email, saved: pinned ? null : saved, ownSpec, statePath });
  if (!found || pinned) {
    const only = choiceFromSpec(ownSpec) || FULL_POLICY.start;
    return { me, models: [], default: only, current: only };
  }
  const { policy, models, current } = found;
  const state = policy.capped ? await withLimitState(statePath, () => loadLimitState(statePath)) : null;
  const credits = guestCredits(limitSlug(email), "", statePath);
  return {
    me,
    models: models.map((key) => {
      const { limited, resetAt } = state
        ? limitStatus(state, email, key, now, credits)
        : { limited: false, resetAt: null };
      return {
        key,
        ...modelLabel(key),
        efforts: [...policy.efforts],
        fast: policy.fast && hasFast(key),
        limited,
        resetAt,
      };
    }),
    default: { ...policy.start },
    current: { ...current },
  };
}

/**
 * Throws the 429 of a used-up model. Spends nothing.
 * @param {{ email: string, choice: ModelChoice, now?: Date, statePath?: string }} opts
 */
export async function requireModelLeft({ email, choice, now = new Date(), statePath = GUEST_LIMITS_PATH }) {
  if (!chatModelPolicy(email)?.capped) return;
  const state = await withLimitState(statePath, () => loadLimitState(statePath));
  const status = limitStatus(state, email, choice.model, now, guestCredits(limitSlug(email), "", statePath));
  if (status.limited) throw limitError(choice.model, status.kind, now);
}

/**
 * Accept one app message: check the choice, then spend one use of it. Throws
 * 403 or 429 before anything has started.
 *
 * The use is written down as pending until settleAppTurn. A worker that dies
 * in between leaves it there, and lostAppTurns finds it at the next boot.
 * @param {{
 *   email: string,
 *   sessionId: string,
 *   saved?: unknown,
 *   ownSpec?: object|null,
 *   asked?: unknown,
 *   now?: Date,
 *   statePath?: string,
 * }} opts
 * @returns {Promise<AppTurn|null>} null for a person with no selector
 */
export async function openAppTurn({ email, sessionId, saved, ownSpec, asked, now = new Date(), statePath = GUEST_LIMITS_PATH }) {
  const found = resolveChoice({ email, saved, ownSpec, asked, statePath });
  if (!found) return null;
  const { policy, picked, current } = found;
  const chargeId = randomUUID();
  const { command } = MODELS[current.model];
  const personKey = limitSlug(email);
  const kind = policy.capped ? limitFor(email, current.model).kind : "unlimited";
  await withLimitState(statePath, async () => {
    let credit = "";
    if (policy.capped) {
      const slot = await takeGuestSlotNow({
        platform: PLATFORM,
        personKey,
        slug: personKey,
        now,
        statePath,
        command,
        ref: `app:${chargeId}`,
      });
      credit = slot.credit || "";
      if (slot.blocked) throw notAllowed(`${fullName(current.model)} is not available to you.`);
      if (slot.overHourly || slot.overDaily) throw limitError(current.model, kind, now);
    }
    const state = await loadLimitState(statePath);
    state.pending[chargeId] = {
      email: canonicalizeEmail(email),
      sessionId,
      personKey,
      command,
      kind,
      window: counterFor(kind, command, now)?.window || "",
      choice: current,
      ...(credit ? { credit } : {}),
      at: now.toISOString(),
    };
    await saveLimitState(state, statePath);
  });
  return {
    email: canonicalizeEmail(email),
    person: personFromEmail(email),
    choice: current,
    // Nothing picked: the chat keeps choosing by its own rules, as it did
    // before there was a selector. A voice chat picks per message, for one.
    spec: picked || policy.capped ? specForChoice(current) : null,
    chargeId,
    capped: policy.capped,
    statePath,
  };
}

/**
 * The message is over. Not answered by the chosen model means the use comes
 * back. Safe to call twice; the first call wins.
 */
export const settleAppTurn = settleCharge;

/**
 * @param {string} chargeId
 * @param {any} row from `pending`
 * @param {string} statePath
 * @returns {AppTurn|null} null for a mention, which has no choice
 */
function pendingTurn(chargeId, row, statePath) {
  const choice = storedChoice(row?.choice);
  if (!choice) return null;
  return {
    email: String(row.email || ""),
    person: personFromEmail(row.email),
    choice,
    spec: specForChoice(choice),
    chargeId,
    capped: chatModelPolicy(row.email)?.capped === true,
    statePath,
  };
}

/**
 * One message a dead worker was charged for. null when it is settled, or the
 * limits file is gone.
 * @param {string|undefined} chargeId
 * @param {string} [statePath]
 */
export async function pendingAppTurn(chargeId, statePath = GUEST_LIMITS_PATH) {
  if (!chargeId) return null;
  const state = await withLimitState(statePath, () => loadLimitState(statePath));
  return pendingTurn(chargeId, state.pending[chargeId], statePath);
}

/**
 * Messages a dead worker left without an answer, by chat. Call at boot, before
 * any new message.
 * @param {string} [statePath]
 * @param {Set<string>} [except] charges somebody else takes care of
 * @returns {Promise<Map<string, AppTurn>>}
 */
export async function lostAppTurns(statePath = GUEST_LIMITS_PATH, except = new Set()) {
  const state = await withLimitState(statePath, () => loadLimitState(statePath));
  // The limits file is in /tmp, so a reboot loses it. The credits are not.
  try {
    const known = Object.values(state.pending).map((row) => String(row?.credit || ""));
    refundLostCredits(new Set(known), creditsPathFor(statePath));
  } catch (err) {
    console.error("[chat-models] lost credits", err);
  }
  /** @type {Map<string, AppTurn>} */
  const out = new Map();
  const rows = Object.entries(state.pending).sort((a, b) => (a[1]?.at < b[1]?.at ? -1 : 1));
  for (const [chargeId, row] of rows) {
    if (except.has(chargeId)) continue;
    // lostMentionCharges has the mentions.
    const turn = pendingTurn(chargeId, row, statePath);
    if (!turn) continue;
    const key = String(row.sessionId || "");
    // Only the newest message of a chat can be its last line.
    await settleAppTurn(out.get(key), { answered: false });
    out.set(key, turn);
  }
  return out;
}

/**
 * What the chat says when the picked model could not take the message.
 * @param {AppTurn} turn
 * @param {{ id?: string }|null} [ran] the model of the turn, when nobody picked
 */
export function unavailableReply(turn, ran) {
  return `${fullName(choiceFromSpec(ran)?.model || turn.choice.model)} isn't available right now.`;
}

/** @param {AppTurn} turn */
export function rejectedReply(turn, canResume = false) {
  const next = canResume ? "then press Resume" : "and send it again";
  return `${choiceLabel(turn.choice)} was rejected, so nothing ran. Pick another model or reasoning level${canResume ? "," : ""} ${next}.${
    turn.capped ? " This message did not count against your limit." : ""
  }`;
}
