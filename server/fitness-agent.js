/**
 * Agent sessions for /fitness text input (iOS). Haiku 5.5 medium, text only.
 * Local only, never a cloud agent.
 */

import { JOB_DOES_ITS_WORK } from "./job-prompt.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isFitnessUser } from "./fitness-data.js";
import { canonicalizeEmail } from "./identity.js";
import { logSdkResult, personFromEmail } from "./usage-log.js";
import { FITNESS_DIR } from "./onedrive-projects.js";
import { YAN_EMAIL } from "./agent-browser.js";
import {
  INTERACTIVE_FALLBACK_DELAYS_MS,
  INTERACTIVE_MODEL_DELAYS_MS,
  createLocalAgent,
  disposeLocalAgent,
  recreateLocalAgent,
  runWithModelFallback,
} from "./agent-turns.js";
import { HAIKU_MEDIUM_SPEC, jobModelSpec } from "./claude-models.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @typedef {{ agent: any, email: string, createdAt: number, lastUsedAt: number }} Session */

/** @type {Map<string, Session>} */
const sessions = new Map();

const SESSION_TTL_MS = 60 * 60 * 1000;

/**
 * @typedef {{ id: string, value: string }} ModelParam
 * @typedef {{ id: string, params: ModelParam[] }} ModelSelection
 */

const DEFAULT_MODEL_SPEC = jobModelSpec(
  process.env.FITNESS_MODEL,
  HAIKU_MEDIUM_SPEC
);

/**
 * @param {{ id: string, params?: ModelParam[] }} spec
 * @returns {ModelSelection}
 */
function modelSelection(spec) {
  return {
    id: String(spec.id),
    params: (spec.params || []).map((p) => ({
      id: String(p.id),
      value: String(p.value),
    })),
  };
}

function minifyReply(text) {
  let s = String(text || "").trim();
  if (!s) return "";
  const lines = s.split(/\r?\n/);
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    let cleaned = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^[-*]\s+/, "");
    if (cleaned) out.push(cleaned);
  }
  s = out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const max = 280;
  if (s.length > max) {
    const cut = s.slice(0, max);
    const lastBreak = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "));
    s = (lastBreak > 60 ? cut.slice(0, lastBreak + 1) : cut).trim() + "…";
  }
  return s;
}

/**
 * @param {string} email
 * @param {string|null|undefined} machineId
 * @param {string|null|undefined} machineName
 */
export function systemPrompt(email, machineId, machineName) {
  const machine = machineId
    ? `The machine open in the app: ${machineName ? `${machineName} (${machineId})` : machineId}. Use it unless the message names another.`
    : "No machine is open in the app. Take the one the message means, or the one used last.";

  return [
    JOB_DOES_ITS_WORK,
    "",
    "You keep the gym log behind yanylevin.com/fitness. Do what the message asks by editing the files, and nothing else.",
    `Work only in ${FITNESS_DIR}/${email}/. Never touch another user's folder or any other file.`,
    "",
    "machines/<machineId>/machine.json: { id, name, order, color }",
    "machines/<machineId>/entries.json: { entries: [{ id, weight, at }] }",
    "",
    "The user never sees your text and cannot answer you. Never ask anything. Take the obvious meaning and act at once. End with one short line.",
    machine,
    "",
    "- Each number is one entry, in the order typed: \"100, 105, 105\" is three entries.",
    "- An entry has a uuid id, the weight as a number, and at, the ISO time now. Put 1 ms between entries typed together.",
    "- Add to entries.json and keep the rest of it.",
    "- When asked to undo or delete, remove only the matching entries, by time, weight, and machine. Clear a machine's whole history only when the user asks for exactly that.",
    "- Create a machine only when the user clearly asks for a new one: machine.json and an empty entries.json, with a #rrggbb color clearly different from every color in the other machine.json files.",
    "- Create no other files. The app groups entries into sessions by itself.",
  ].join("\n");
}

function sweepExpired() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastUsedAt > SESSION_TTL_MS) {
      sessions.delete(id);
      disposeLocalAgent(session.agent).catch(() => {});
    }
  }
}

setInterval(sweepExpired, 5 * 60 * 1000).unref?.();

/**
 * @param {string} email
 */
export async function startFitnessAgent(email) {
  const normalized = canonicalizeEmail(email);
  if (!isFitnessUser(normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }

  const model = modelSelection(DEFAULT_MODEL_SPEC);
  /** @type {any} */
  let agent = null;
  await runWithModelFallback({
    prefix: "fitness-agent-create",
    preferredModel: model,
    delaysMs: INTERACTIVE_MODEL_DELAYS_MS,
    fallbackModel: null,
    fallbackDelaysMs: INTERACTIVE_FALLBACK_DELAYS_MS,
    laterDelaysMs: [],
    run: async (currentModel) => {
      agent = await createLocalAgent({
        model: currentModel,
        cwd: REPO_ROOT,
      });
      return { status: "finished", result: "ok" };
    },
  });
  if (!agent) {
    const err = new Error("failed to create fitness agent");
    err.status = 503;
    throw err;
  }

  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `fit-${Date.now().toString(36)}`;

  sessions.set(id, {
    agent,
    email: normalized,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  });

  return { sessionId: id, email: normalized };
}

/**
 * @param {string} sessionId
 * @param {string} email
 * @param {string} message
 * @param {{ machineId?: string, machineName?: string }} [ctx]
 */
export async function messageFitnessAgent(sessionId, email, message, ctx = {}) {
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  const text = String(message || "").trim();
  if (!sid || !text) {
    const err = new Error("sessionId and message required");
    err.status = 400;
    throw err;
  }

  const session = sessions.get(sid);
  if (!session) {
    const err = new Error("session not found");
    err.status = 404;
    throw err;
  }
  if (session.email !== normalized) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }

  session.lastUsedAt = Date.now();
  const model = modelSelection(DEFAULT_MODEL_SPEC);

  const prompt = [
    systemPrompt(
      normalized,
      ctx.machineId ? String(ctx.machineId) : null,
      ctx.machineName ? String(ctx.machineName) : null
    ),
    "",
    "User:",
    text,
  ].join("\n");

  /** @type {string[]} */
  const chunks = [];
  const outcome = await runWithModelFallback({
    prefix: "fitness-agent",
    preferredModel: model,
    delaysMs: INTERACTIVE_MODEL_DELAYS_MS,
    fallbackModel: null,
    fallbackDelaysMs: INTERACTIVE_FALLBACK_DELAYS_MS,
    laterDelaysMs: [],
    onBeforeAttempt: async ({ model: nextModel, recreate }) => {
      if (recreate) {
        const previous = session.agent;
        session.agent = null;
        await recreateLocalAgent({
          model: nextModel,
          cwd: REPO_ROOT,
          previous,
          attach: (agent) => {
            session.agent = agent;
          },
        });
      } else if (!session.agent) {
        session.agent = await createLocalAgent({
          model: nextModel,
          cwd: REPO_ROOT,
        });
      }
    },
    run: async (nextModel) => {
      if (!session.agent) {
        session.agent = await createLocalAgent({
          model: nextModel,
          cwd: REPO_ROOT,
        });
      }
      chunks.length = 0;
      const run = await session.agent.send(prompt, { model: nextModel, person: personFromEmail(normalized), job: "fitness-agent", replyStyle: false, local: { allowCua: normalized === YAN_EMAIL } });
      try {
        if (typeof run.stream === "function") {
          for await (const event of run.stream()) {
            if (event?.type === "assistant" && event.message?.content) {
              for (const block of event.message.content) {
                if (block?.type === "text" && typeof block.text === "string") {
                  chunks.push(block.text);
                }
              }
            }
          }
        }
      } catch (err) {
        console.error("[fitness-agent] stream", err);
      }
      return run.wait();
    },
  });
  const result = outcome.result;
  await logSdkResult({
    person: personFromEmail(normalized),
    kind: "fitness-agent",
    threadId: sid,
    prompt: text,
    model: outcome.model || model,
    result,
    always: true,
  }).catch((err) => console.error("[usage] fitness log failed", err));
  let content =
    result && typeof result.result === "string" ? result.result.trim() : "";
  if (!content) {
    for (let i = chunks.length - 1; i >= 0; i--) {
      const piece = String(chunks[i] || "").trim();
      if (piece) {
        content = piece;
        break;
      }
    }
  }
  content = minifyReply(content);
  if (!content) {
    content =
      result?.status === "error"
        ? "The fitness agent hit an error. Try again."
        : "Done.";
  }

  return { ok: true, reply: content, sessionId: sid };
}

/**
 * @param {string} sessionId
 * @param {string} email
 */
export async function stopFitnessAgent(sessionId, email) {
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  const session = sessions.get(sid);
  if (!session) return { ok: true, stopped: false };
  if (session.email !== normalized) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  sessions.delete(sid);
  await disposeLocalAgent(session.agent);
  return { ok: true, stopped: true };
}
