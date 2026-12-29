/**
 * Shared constants for the API <-> agent worker loopback channel.
 */

export const AGENT_WORKER_HOST = "127.0.0.1";
export const AGENT_WORKER_PORT = Number(process.env.AGENT_WORKER_PORT) || 3005;
export const AGENT_WORKER_LABEL = "com.personalagent.agent-worker";

/** personal-agent.js exports the API may call through POST /rpc. */
export const AGENT_WORKER_METHODS = Object.freeze([
  "startAgent",
  "messageAgent",
  "promoteQueuedTurn",
  "stopAgent",
  "getAgentState",
  "getModelOptions",
  "getActiveAgent",
  "getRunningAgents",
  "listAgentChats",
  "resumeAgent",
  "warmAgent",
  "markAgentChatRead",
  "resolveChatUploadFile",
  "scheduleFutureAgentLive",
  "restartFutureAgentLive",
  "updateFutureAgentLive",
  "cancelFutureAgentLive",
  "postVoiceRecording",
  "voiceState",
  "voiceAudio",
  "voicePlayed",
  "voiceDismiss",
]);

const PUBLIC_ERROR_CODES = new Set(["model_limit", "model_not_allowed", "queue_full", "resume_gone", "resume_not_yours", "resume_files_gone"]);

/**
 * What a client may see of an error besides its text. Other codes, such as
 * ENOENT, stay on this Mac.
 * @param {any} err
 * @returns {{ code?: string, model?: string, resetAt?: string }}
 */
export function publicErrorFields(err) {
  if (!PUBLIC_ERROR_CODES.has(err?.code)) return {};
  return {
    code: err.code,
    ...(err.model ? { model: String(err.model) } : {}),
    ...(err.resetAt ? { resetAt: String(err.resetAt) } : {}),
  };
}

export function agentWorkerBaseUrl() {
  return (
    String(process.env.AGENT_WORKER_URL || "").replace(/\/+$/, "") ||
    `http://${AGENT_WORKER_HOST}:${AGENT_WORKER_PORT}`
  );
}

/** AGENT_WORKER=inprocess runs agents inside the API (old behavior, dev/tests). */
export function agentWorkerInProcess() {
  return String(process.env.AGENT_WORKER || "").trim().toLowerCase() === "inprocess";
}
