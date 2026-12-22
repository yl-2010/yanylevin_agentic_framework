/**
 * Yan Levin personal-site Mac Express API.
 * Pattern matches ExampleCo / ExampleNotes: JWT from Vercel, LM Studio GPT-OSS, Cloudflare Tunnel.
 *
 * Port 3004 — public hostname api.yanylevin.com (own tunnel; never expose :1234).
 */

import express from "express";
import cors from "cors";
import { authConfigured, requireAuth, getAuthConfig } from "./auth.js";
import { cloudBackupPreferred } from "./cloud-storage-io.js";
import { createBrainSnapshotHandler } from "./brain-site.js";
import { probeLmStudio, getLmStudioConfig } from "./lmstudio.js";
import { t3ClaudeText } from "./t3-runtime.js";
import { HAIKU_MEDIUM_SPEC } from "./claude-models.js";
import {
  buildYanSystemPrompt,
  invalidateYanMarkdownCache,
  getKnowledgeStats,
} from "./yan-kb.js";
import { appendChatTurn, isChatLogViewer, readChatLog } from "./chat-log.js";
import { appendLogin, readLoginLog } from "./login-log.js";
import { recordAccountDeletionRequest } from "./account-delete.js";
import { extractClientSignals } from "./client-signals.js";
import { mintVisitorToken } from "./mint.js";
import { finalizeChatTheme } from "./chat-theme.js";
import {
  isHomeUser,
  readHomeTree,
  setTodoDone,
  setCapsuleVote,
  markProjectOpened,
  resolveContextFile,
  sendContextFile,
} from "./home-data.js";
import { createHomeTreeCache } from "./home-tree-cache.js";
import { compressResponses, sendPackedJson } from "./http-compress.js";
import {
  readCelebrationState,
  toggleCelebrationSign,
} from "./jype-celebration-state.js";
import {
  ingestTokenMatches,
  isYanLocationUser,
  writePhoneLocation,
} from "./phone-location.js";
import {
  appBuildAllowed,
  appDeviceCards,
  ensureAppBuildToken,
  isLocalAppBuild,
  recordAppEvent,
  recordAppSource,
} from "./app-devices.js";
import { noteStudioInstall, startStudioSourceLoop } from "./app-build-studio.js";
import { healthTokenMatches, writeHealthDump } from "./phone-health.js";
import { writeLifeStateIntent } from "./life-state-intent.js";
import { briefingRunner, startDailyBriefingScheduler } from "./daily-briefing-agent.js";
import { startApStudyScheduler } from "./ap-study.js";
import { startLocationHistoryScheduler } from "./location-history-agent.js";
import { startLocationEnrichmentScheduler } from "./location-enrichment-agent.js";
import { startContextSynthesisScheduler } from "./context-synthesis-agent.js";
import { startChatTitleRefreshScheduler } from "./chat-title-refresh-agent.js";
import { startLifeStateCleanupScheduler } from "./life-state-cleanup-agent.js";
import { startCanvasSyncScheduler, seedLiveCanvasTodoDone, syncCanvasTodoDone, YAN_EMAIL } from "./canvas-sync.js";
import { canonicalizeEmail, isFullAccessEmail, isJypeAccessEmail } from "./identity.js";
import { mountClaudeUsage } from "./claude-usage.js";
import { ingestTokenOk, ingestUsageBatch } from "./usage-log.js";
import {
  revealOpenHomeObject,
  syncOnedriveObjectVisibility,
} from "./home-onedrive-visibility.js";
import {
  onOnedriveSnapshotWrote,
  startOnedriveSnapshotLoop,
} from "./home-onedrive-snapshot.js";
import { startHealthTakeawaysScheduler } from "./health-takeaways-agent.js";
import { startLocationBrainScheduler } from "./location-brain-agent.js";
import { startHealthBrainScheduler } from "./health-brain-agent.js";
import { startFactCheckScheduler } from "./fact-check-agent.js";
import { startLifeStateScheduler } from "./life-state-agent.js";
import { lightsStatePath, startHomeAgentScheduler, vacuumStatePath } from "./home-agent.js";
import { readAgentActions } from "./agent-actions.js";
import { attachHomeEvents, notifyHomeResync } from "./home-events.js";
import {
  startAgent,
  messageAgent,
  promoteQueuedTurn,
  stopAgent,
  getAgentState,
  getActiveAgent,
  getModelOptions,
  getRunningAgents,
  listAgentChats,
  resumeAgent,
  warmAgent,
  markAgentChatRead,
  resolveChatUploadFile,
  postVoiceRecording,
  voiceState,
  voiceAudio,
  voicePlayed,
  voiceDismiss,
  ensureAgentWorker,
  startAgentWorkerBridge,
  startAgentWorkerWatchdog,
  startInProcessAgentSchedulers,
} from "./agent-worker-client.js";
import { agentWorkerInProcess, publicErrorFields } from "./agent-worker-protocol.js";
import { createAgentListApi, syncOpts, wantsSyncStream } from "./agent-sync-api.js";
import { recordingPayload } from "./voice-agent.js";
import {
  listUpcomingFutureAgents,
  publicFutureAgentEntry,
} from "./future-agents.js";
import { listPublicGradeWatches, startGradeWatchScheduler } from "./grade-watch.js";
import { readPasswordAccess } from "./passwords.js";
import {
  isFitnessUser,
  readFitnessTree,
  appendFitnessEntries,
  ensureFitnessUser,
} from "./fitness-data.js";
import { attachFitnessEvents } from "./fitness-events.js";
import { startLocalIpc } from "./local-ipc.js";
import { startAppleMailFileScheduler } from "./apple-mail-file.js";
import { startCalendarReconcileScheduler } from "./calendar-memory.js";
import {
  startSchoolMailCalendarScheduler,
  startTeamsChannelCalendarScheduler,
} from "./calendar-on-demand.js";
import {
  startFitnessAgent,
  messageFitnessAgent,
  stopFitnessAgent,
} from "./fitness-agent.js";
import { attachStudyRoutes } from "./study.js";
import { attachWriteRoutes } from "./notebooks/routes.js";
import { attachTrackpadRelay } from "./trackpad-relay.js";
import { readQuizAttempt, saveQuizAttempt } from "./quiz-attempts.js";
import {
  attachChatDraftRoutes,
  chatDraftsRoot,
  listDrafts,
  loadMessageDraft,
} from "./chat-drafts.js";

const PORT = Number(process.env.PORT || 3004);
const HOST = process.env.HOST || "0.0.0.0";

const DEFAULT_ORIGINS = [
  "https://yanylevin.com",
  "https://www.yanylevin.com",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

function allowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS;
  if (!raw) return DEFAULT_ORIGINS;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Very small in-memory rate limit for visitor token minting. */
const tokenHits = new Map();
function rateLimitOk(ip, limit = 30, windowMs = 60_000) {
  const now = Date.now();
  const key = ip || "unknown";
  let bucket = tokenHits.get(key);
  if (!bucket || now - bucket.start > windowMs) {
    bucket = { start: now, count: 0 };
    tokenHits.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

const app = express();
// Installed iOS and cached pages still call /api/education.
app.use((req, _res, next) => {
  const url = req.url || "";
  if (
    url === "/api/education" ||
    url.startsWith("/api/education/") ||
    url.startsWith("/api/education?")
  ) {
    req.url = "/api/home" + url.slice("/api/education".length);
  }
  next();
});
app.set("trust proxy", 1);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      const list = allowedOrigins();
      if (list.includes(origin) || list.includes("*")) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
    maxAge: 7200, // the browser asks once per URL, not before every call
    // Each page has its own URL. A script that holds the tag can still ask for a 304.
    exposedHeaders: ["ETag"],
  })
);
app.use(compressResponses);
/** 100mb: home attachments are JSON+base64 (~4/3 wire size); 64MB raw ≈ 86MB on the wire. */
app.use(express.json({ limit: "100mb" }));
attachTrackpadRelay(app);

app.get("/health", async (_req, res) => {
  const lm = await probeLmStudio();
  const { issuer, audience } = getAuthConfig();
  const kb = getKnowledgeStats();
  res.json({
    ok: true,
    service: "yanylevin-server",
    authConfigured: authConfigured(),
    jwt: { issuer, audience },
    knowledgeBase: kb,
    lmStudio: {
      ok: lm.ok,
      baseUrl: lm.baseUrl,
      model: lm.model,
      modelLoaded: lm.modelLoaded ?? false,
    },
    time: new Date().toISOString(),
  });
});

/**
 * Mint a short-lived visitor JWT for the public FAQ chatbot.
 * Used by local preview and as a fallback when the Vercel bridge is unavailable.
 */
app.get("/api/visitor-token", async (req, res) => {
  try {
    if (!authConfigured()) {
      res.status(503).json({ ok: false, error: "AUTH_SECRET not configured" });
      return;
    }
    const ip = req.ip || req.socket?.remoteAddress || "";
    if (!rateLimitOk(ip)) {
      res.status(429).json({ ok: false, error: "rate limit exceeded" });
      return;
    }
    const token = await mintVisitorToken();
    const { issuer, audience } = getAuthConfig();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      token,
      expiresIn: 600,
      issuer,
      audience,
    });
  } catch (err) {
    console.error("[/api/visitor-token]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "token mint failed",
    });
  }
});

/**
 * Free-form chat against GPT-OSS for the site chatbot.
 * Requires Bearer JWT. Slim system prompt + per-turn yan.md section retrieval.
 */
app.post("/api/chat", requireAuth, async (req, res) => {
  try {
    const messages = req.body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ ok: false, error: "messages required" });
      return;
    }
    const safe = messages
      .filter(
        (m) =>
          m &&
          typeof m.role === "string" &&
          typeof m.content === "string" &&
          ["system", "user", "assistant"].includes(m.role)
      )
      .slice(-40)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 16000) }));

    if (!safe.length) {
      res.status(400).json({ ok: false, error: "no valid messages" });
      return;
    }

    // Always ground answers in yan.md — strip client system messages so visitors
    // cannot override the knowledge base / persona.
    const conversation = safe.filter((m) => m.role !== "system");
    if (!conversation.length) {
      res.status(400).json({ ok: false, error: "no user messages" });
      return;
    }

    const baseUi =
      req.body?.uiContext && typeof req.body.uiContext === "object"
        ? req.body.uiContext
        : {};

    const lastUser = [...conversation]
      .reverse()
      .find((m) => m.role === "user");
    const query = typeof lastUser?.content === "string" ? lastUser.content : "";

    const grounded = [
      {
        role: "system",
        content: buildYanSystemPrompt(baseUi, { query }),
      },
      ...conversation,
    ];

    const prompt = grounded
      .map((m) => `${m.role}: ${m.content}`)
      .join("\n\n");
    const content = await t3ClaudeText(prompt, { model: HAIKU_MEDIUM_SPEC });
    const result = {
      content,
      model: HAIKU_MEDIUM_SPEC.id,
      usage: null,
    };

    // Theme updates only when the model emits [[set_theme:…]] (or compatible JSON).
    const applied = finalizeChatTheme(result.content);

    // Audit trail: every user prompt + model reply → data/chat-log.md
    const signals = extractClientSignals(req);
    appendChatTurn({
      messages: conversation,
      assistantContent: applied.content,
      model: result.model,
      ...signals,
    }).catch((err) => console.error("[chat-log]", err));

    /** @type {Record<string, unknown>} */
    const payload = {
      ok: true,
      content: applied.content,
      model: result.model,
      usage: result.usage,
      lmStudio: getLmStudioConfig(),
    };
    if (applied.themeUpdate) {
      payload.themeUpdate = applied.themeUpdate;
    }
    res.json(payload);
  } catch (err) {
    console.error("[/api/chat]", err);
    res.status(502).json({ ok: false, error: err.message || "chat failed" });
  }
});

/**
 * Chat audit log for the gated /dashboard (operator only).
 * Visitor JWTs are rejected — require a full-access email claim.
 */
app.get("/api/chat-log", requireAuth, async (req, res) => {
  try {
    if (!isChatLogViewer(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }

    const { entries, mtimeMs, size } = await readChatLog();
    // Newest first for the dashboard feed.
    const newestFirst = entries.slice().reverse();

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      count: newestFirst.length,
      mtimeMs,
      size,
      entries: newestFirst,
    });
  } catch (err) {
    console.error("[/api/chat-log]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "chat-log read failed",
    });
  }
});

/**
 * iPhone, iPad, and Watch install status for /dashboard.
 * Same viewers as the chat log.
 */
app.get("/api/app-devices", requireAuth, async (req, res) => {
  try {
    if (!isChatLogViewer(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    const devices = await appDeviceCards();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, devices });
  } catch (err) {
    console.error("[/api/app-devices]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "app-devices read failed",
    });
  }
});

/**
 * Record a successful Google login (called from Vercel OAuth callback).
 * Email is taken from the JWT — body email is ignored for trust.
 */
app.post("/api/login-log", requireAuth, async (req, res) => {
  try {
    const email = String(req.user?.email || "")
      .trim()
      .toLowerCase();
    if (!email || !email.includes("@")) {
      res.status(400).json({ ok: false, error: "email required" });
      return;
    }

    const result = await appendLogin({ email });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, email: result.email, appended: result.appended });
  } catch (err) {
    console.error("[/api/login-log POST]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "login-log append failed",
    });
  }
});

/**
 * Quiz answers for the signed-in Google account.
 * Email is the JWT. The body cannot name a different account.
 */
app.post("/api/home/quiz-attempt", requireAuth, async (req, res) => {
  try {
    const doc = await saveQuizAttempt(req.user?.email, req.body || {});
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      quizId: doc.quizId,
      score: doc.score,
      total: doc.total,
      updatedAt: doc.updatedAt,
    });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("[/api/home/quiz-attempt POST]", err);
    res.status(status).json({
      ok: false,
      error: err.message || "quiz save failed",
    });
  }
});

app.get("/api/home/quiz-attempt", requireAuth, async (req, res) => {
  try {
    const quiz = String(req.query?.quiz || "");
    const doc = await readQuizAttempt(req.user?.email, quiz);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, attempt: doc });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("[/api/home/quiz-attempt GET]", err);
    res.status(status).json({
      ok: false,
      error: err.message || "quiz read failed",
    });
  }
});

/**
 * App Store account-deletion request (iOS). JWT email must match body email.
 */
app.post("/api/account-delete", requireAuth, async (req, res) => {
  try {
    const email = String(req.user?.email || "")
      .trim()
      .toLowerCase();
    if (!email || !email.includes("@")) {
      res.status(400).json({ ok: false, error: "email required" });
      return;
    }
    const result = await recordAccountDeletionRequest({ email });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      email: result.email,
      recorded: result.recorded,
      message:
        "Deletion request recorded. Client session should be cleared. Contact you@example.com for home-folder removal.",
    });
  } catch (err) {
    console.error("[/api/account-delete]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "account-delete failed",
    });
  }
});

/**
 * Full brain snapshot for the gated /brain/ site (operator only).
 * Rebuilt live on the Mac Studio by scripts/brain-data/refresh.mjs (LaunchAgent com.yanylevin.brain-data) into
 * BRAIN_SITE_DIR (~/Library/Application Support/yanylevin/brain-site). Read per request. Never a static file on Vercel.
 */
app.get("/api/brain", requireAuth, createBrainSnapshotHandler());

/**
 * Untruncated text for the /brain/ detail card (Yan only): full summary/details of every node brain.json clips.
 * Same gate and folder as /api/brain (.backend/brain-site/brain-text.json).
 */
app.get(
  "/api/brain-text",
  requireAuth,
  createBrainSnapshotHandler({ file: "brain-text.json" }),
);

/**
 * Tiny version stamp of the live brain snapshot (version, newest dates, counts). /brain/ polls it to pick up new
 * data without a hard refresh. Same gate and folder as /api/brain.
 */
app.get(
  "/api/brain-meta",
  requireAuth,
  createBrainSnapshotHandler({ file: "brain-meta.json" }),
);

/**
 * Hierarchy rank snapshot for the gated /brain/#/rank page (Yan only).
 * Same gate and folder as /api/brain. Missing file is 404 until the snapshot writes it.
 */
app.get(
  "/api/brain-rank",
  requireAuth,
  createBrainSnapshotHandler({ file: "rank.json" }),
);

/**
 * Login audit log for the gated /dashboard (operator only).
 */
app.get("/api/future-agents", requireAuth, async (req, res) => {
  try {
    if (!isChatLogViewer(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    const entries = (await listUpcomingFutureAgents()).map(publicFutureAgentEntry);
    const gradeWatches = await listPublicGradeWatches();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, count: entries.length, entries, gradeWatches });
  } catch (err) {
    console.error("[/api/future-agents]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "future-agents read failed",
    });
  }
});

app.get("/api/password-access", requireAuth, async (req, res) => {
  try {
    if (canonicalizeEmail(req.user?.email) !== "you@example.com") {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    const entries = await readPasswordAccess();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, count: entries.length, entries });
  } catch (err) {
    console.error("[/api/password-access]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "password-access read failed",
    });
  }
});

app.get("/api/agent-actions", requireAuth, async (req, res) => {
  try {
    if (!isChatLogViewer(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }

    const read = await readAgentActions({
      lightsPath: lightsStatePath(),
      vacuumPath: vacuumStatePath(),
    });
    const yan = canonicalizeEmail(req.user?.email) === YAN_EMAIL;
    const entries = yan
      ? read.entries
      : read.entries.filter((entry) => entry.kind !== "password");

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      count: entries.length,
      mtimeMs: read.mtimeMs,
      size: read.size,
      entries,
      briefingRunner: briefingRunner(),
    });
  } catch (err) {
    console.error("[/api/agent-actions]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "agent-actions read failed",
    });
  }
});

function requireUsageReader(req, res, next) {
  return requireAuth(req, res, () => {
    if (!isFullAccessEmail(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    next();
  });
}

app.post("/api/usage/ingest", async (req, res) => {
  try {
    if (!ingestTokenOk(req.get("authorization") || "")) {
      requireUsageReader(req, res, async () => {
        try {
          const result = await ingestUsageBatch(req.body || {});
          res.json(result);
        } catch (err) {
          console.error("[/api/usage/ingest]", err);
          res.status(500).json({ ok: false, error: "usage ingest failed" });
        }
      });
      return;
    }
    const result = await ingestUsageBatch(req.body || {});
    res.json(result);
  } catch (err) {
    console.error("[/api/usage/ingest]", err);
    res.status(500).json({ ok: false, error: "usage ingest failed" });
  }
});

app.post("/api/usage/grokbot", async (req, res) => {
  const run = async () => {
    try {
      const { ingestGrokBotSnapshot } = await import("./grokbot-usage.js");
      res.json(await ingestGrokBotSnapshot(req.body || {}));
    } catch (err) {
      const { isSnapshotError } = await import("./grokbot-usage.js");
      if (isSnapshotError(err)) {
        res.status(400).json({ ok: false, error: err.message });
        return;
      }
      console.error("[/api/usage/grokbot]", err);
      res.status(500).json({ ok: false, error: "grokbot usage ingest failed" });
    }
  };
  if (ingestTokenOk(req.get("authorization") || "")) {
    await run();
    return;
  }
  requireUsageReader(req, res, run);
});

mountClaudeUsage(app, { reader: requireUsageReader, tokenOk: ingestTokenOk });

app.get("/api/login-log", requireAuth, async (req, res) => {
  try {
    if (!isChatLogViewer(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }

    const { entries, mtimeMs, size } = await readLoginLog();
    const newestFirst = entries.slice().reverse();

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      count: newestFirst.length,
      mtimeMs,
      size,
      entries: newestFirst,
    });
  } catch (err) {
    console.error("[/api/login-log GET]", err);
    res.status(500).json({
      ok: false,
      error: err.message || "login-log read failed",
    });
  }
});

/**
 * Home academic OS — gated to the operator.
 * Separate from /api/chat (LM Studio). Local Cursor SDK only.
 */
function requireHomeUser(req, res, next) {
  requireAuth(req, res, () => {
    if (!isHomeUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    next();
  });
}

function requireJypeUser(req, res, next) {
  requireAuth(req, res, () => {
    if (!isJypeAccessEmail(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    next();
  });
}

const JYPE_WS = { workspace: "jype" };

/**
 * /agent/model-options: what the signed-in person may pick, in this chat or in
 * a new one. See docs/CHAT_MODELS.md.
 * @param {string} [workspace]
 */
function modelOptionsRoute(workspace = "") {
  return async (req, res) => {
    try {
      const result = await getModelOptions(req.user.email, {
        workspace,
        sessionId: req.query?.sessionId,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    } catch (err) {
      console.error(`[${req.path}]`, err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "model options failed",
      });
    }
  };
}

/**
 * /agent/message. An optional draftId sends that draft's stored files with
 * the turn, then deletes the draft once messageAgent accepts it.
 * @param {import('express').Request} req
 * @param {string} [workspace]
 */
async function postAgentMessage(req, workspace = "") {
  const draft = await loadMessageDraft(req.user.email, workspace, req.body?.draftId);
  const result = await messageAgent(
    req.body?.sessionId,
    req.user.email,
    req.body?.message,
    req.body?.attachments,
    req.body?.uiContext,
    req.body?.interrupt,
    {
      files: draft.files,
      clientId: req.body?.clientId,
      retry: req.body?.retry,
      app: true,
      modelChoice: req.body?.modelChoice,
      ...syncOpts(req.body),
    }
  );
  await draft.consume();
  return result;
}

/**
 * @param {string} email
 * @param {{ workspace?: string }} [opts]
 */
async function listAgentChatsWithDrafts(email, opts = {}) {
  const result = await listAgentChats(email, opts);
  let drafts = [];
  if (!opts.origin) {
    try {
      drafts = await listDrafts(chatDraftsRoot(email, opts.workspace));
    } catch (err) {
      console.error("[agent/chats] drafts", err);
    }
  }
  return { ...result, drafts };
}

/** `?since=` answers. See docs/AGENT_SYNC.md. */
const agentLists = createAgentListApi(listAgentChatsWithDrafts);

function bearerToken(req) {
  const header = req.headers.authorization || req.headers.Authorization;
  if (!header || typeof header !== "string") return "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

/** iOS session JWT (Yan) or LOCATION_INGEST_TOKEN for an iPhone Shortcut. */
function requireYanLocationWriter(req, res, next) {
  if (ingestTokenMatches(bearerToken(req))) {
    req.locationSource = "shortcut";
    next();
    return;
  }
  requireHomeUser(req, res, () => {
    if (!isYanLocationUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    req.locationSource = "ios";
    next();
  });
}

app.post("/api/home/app-build", async (req, res) => {
  if (!(await appBuildAllowed(req))) {
    res.status(403).json({ ok: false, error: "forbidden" });
    return;
  }
  try {
    const saved = await recordAppEvent("built", req.body);
    if (isLocalAppBuild(req)) {
      try {
        await noteStudioInstall(req.body);
      } catch (err) {
        console.error("[app-build] studio install", err instanceof Error ? err.message : err);
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, slot: req.body?.slot, at: saved.at });
  } catch (err) {
    console.error("[/api/home/app-build]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "app-build failed",
    });
  }
});

app.post("/api/home/app-source", async (req, res) => {
  if (!(await appBuildAllowed(req))) {
    res.status(403).json({ ok: false, error: "forbidden" });
    return;
  }
  try {
    const saved = await recordAppSource(req.body);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, at: saved.at });
  } catch (err) {
    console.error("[/api/home/app-source]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "app-source failed",
    });
  }
});

app.post("/api/home/app-open", requireAuth, async (req, res) => {
  try {
    if (!isYanLocationUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    const saved = await recordAppEvent("opened", req.body);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, slot: req.body?.slot, at: saved.at });
  } catch (err) {
    console.error("[/api/home/app-open]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "app-open failed",
    });
  }
});

app.post("/api/home/location", requireYanLocationWriter, async (req, res) => {
  try {
    const saved = await writePhoneLocation(req.body, {
      source: req.locationSource,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      latitude: saved.latitude,
      longitude: saved.longitude,
      receivedAt: saved.receivedAt,
    });
  } catch (err) {
    console.error("[/api/home/location]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "location write failed",
    });
  }
});

/** Phone dock Shortcut: LOCATION_INGEST_TOKEN or HEALTH_INGEST_TOKEN, or Yan JWT. */
function requireYanIntentWriter(req, res, next) {
  const token = bearerToken(req);
  if (ingestTokenMatches(token) || healthTokenMatches(token)) {
    req.locationSource = "shortcut";
    next();
    return;
  }
  requireHomeUser(req, res, () => {
    if (!isYanLocationUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    req.locationSource = "ios";
    next();
  });
}

/** Phone Shortcuts: dock, unplug, Driving Focus, Tesla Bluetooth. */
app.post("/api/home/life-state-intent", requireYanIntentWriter, async (req, res) => {
  try {
    const saved = await writeLifeStateIntent(req.body);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      received: "yes",
      kind: saved.kind,
      orientation: saved.orientation,
      at: saved.at,
    });
  } catch (err) {
    console.error("[/api/home/life-state-intent]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "intent write failed",
    });
  }
});

/** iPhone Shortcut bearer token, or Yan's session JWT. */
function requireYanHealthWriter(req, res, next) {
  if (healthTokenMatches(bearerToken(req))) {
    req.healthSource = "shortcut";
    next();
    return;
  }
  requireHomeUser(req, res, () => {
    if (!isYanLocationUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    req.healthSource = "ios";
    next();
  });
}

app.post("/api/home/health", requireYanHealthWriter, async (req, res) => {
  try {
    const saved = await writeHealthDump(req.body, {
      source: req.healthSource,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, received: "yes", ...saved });
  } catch (err) {
    console.error("[/api/home/health]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "health write failed",
    });
  }
});

const homeTrees = createHomeTreeCache();
let onedriveVisibilityJob = null;
let onedriveVisibilityFinishedAt = 0;
const ONEDRIVE_VISIBILITY_GAP_MS = 3 * 60_000;

function scheduleOnedriveVisibility(email) {
  if (canonicalizeEmail(email) !== YAN_EMAIL) return;
  if (cloudBackupPreferred()) return;
  if (onedriveVisibilityJob) return;
  if (Date.now() - onedriveVisibilityFinishedAt < ONEDRIVE_VISIBILITY_GAP_MS) return;
  onedriveVisibilityJob = syncOnedriveObjectVisibility(email)
    .catch((err) => console.error("[onedrive-visibility]", err))
    .finally(() => {
      onedriveVisibilityJob = null;
      onedriveVisibilityFinishedAt = Date.now();
    });
}

app.get("/api/home/data", requireHomeUser, async (req, res) => {
  try {
    // Finder reveal writes OneDrive. Do not make the page wait on it.
    revealOpenHomeObject(req.user.email, req.query || {}).catch((err) => {
      console.error("[onedrive-reveal]", err);
    });
    const body = await homeTrees.payload(req.user.email, {
      live: /^(1|true|yes)$/i.test(String(req.query?.live || "")),
      // Widgets ask for widget=1. The full tree is over the 4MB defaults limit.
      widget: /^(1|true|yes)$/i.test(String(req.query?.widget || "")),
    });
    // Finder hide/show walks the same CloudStorage files. Not on every poll.
    scheduleOnedriveVisibility(req.user.email);
    // The signed-in browser may keep its copy, but must ask before using it.
    res.setHeader("Cache-Control", "private, no-cache");
    await sendPackedJson(req, res, body);
  } catch (err) {
    console.error("[/api/home/data]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "home data failed",
    });
  }
});

app.get("/api/home/file", requireHomeUser, async (req, res) => {
  try {
    const file = await resolveContextFile(req.user.email, {
      scope: req.query?.scope,
      id: req.query?.id,
      classId: req.query?.classId,
      projectId: req.query?.projectId,
      name: req.query?.name,
      source: req.query?.source,
      path: req.query?.path,
      rel: req.query?.rel,
    });
    await sendContextFile(res, file);
  } catch (err) {
    console.error("[/api/home/file]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "file failed",
      });
    }
  }
});

app.patch(
  "/api/home/todo/:id/done",
  requireHomeUser,
  async (req, res) => {
    try {
      const done = Boolean(req.body?.done);
      const classId =
        req.body?.classId != null && String(req.body.classId).trim() !== ""
          ? String(req.body.classId).trim()
          : req.query?.classId != null && String(req.query.classId).trim() !== ""
            ? String(req.query.classId).trim()
            : null;
      const projectId =
        req.body?.projectId != null && String(req.body.projectId).trim() !== ""
          ? String(req.body.projectId).trim()
          : req.query?.projectId != null &&
              String(req.query.projectId).trim() !== ""
            ? String(req.query.projectId).trim()
            : null;
      const props = await setTodoDone(req.user.email, req.params.id, done, {
        classId,
        projectId,
      });
      homeTrees.invalidate();
      if (canonicalizeEmail(req.user.email) === YAN_EMAIL) {
        await seedLiveCanvasTodoDone(props, done);
        syncCanvasTodoDone(props, done).catch((err) =>
          console.error("[canvas-sync] todo done", err)
        );
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        id: req.params.id,
        classId: classId || null,
        projectId: projectId || null,
        todo: props,
      });
    } catch (err) {
      console.error("[/api/home/todo/done]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "todo update failed",
      });
    }
  }
);

app.post(
  "/api/home/project/:id/opened",
  requireHomeUser,
  async (req, res) => {
    try {
      const result = await markProjectOpened(req.user.email, req.params.id);
      homeTrees.invalidate();
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[/api/home/project/opened]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "project open failed",
      });
    }
  }
);

app.patch(
  "/api/home/todo/:id/capsule/:capsuleId/vote",
  requireHomeUser,
  async (req, res) => {
    try {
      const classId =
        req.body?.classId != null && String(req.body.classId).trim() !== ""
          ? String(req.body.classId).trim()
          : req.query?.classId != null && String(req.query.classId).trim() !== ""
            ? String(req.query.classId).trim()
            : null;
      const projectId =
        req.body?.projectId != null && String(req.body.projectId).trim() !== ""
          ? String(req.body.projectId).trim()
          : req.query?.projectId != null &&
              String(req.query.projectId).trim() !== ""
            ? String(req.query.projectId).trim()
            : null;
      const vote = Object.prototype.hasOwnProperty.call(req.body || {}, "vote")
        ? req.body.vote
        : null;
      const props = await setCapsuleVote(
        req.user.email,
        req.params.id,
        req.params.capsuleId,
        vote,
        { classId, projectId }
      );
      homeTrees.invalidate();
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        id: req.params.id,
        capsuleId: req.params.capsuleId,
        classId: classId || null,
        projectId: projectId || null,
        todo: props,
      });
    } catch (err) {
      console.error("[/api/home/todo/capsule/vote]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "capsule vote failed",
      });
    }
  }
);

app.get("/api/home/events", requireHomeUser, (req, res) => {
  try {
    attachHomeEvents(req, res, req.user.email, {
      sync: wantsSyncStream(req.query),
      onChatFile: () => agentLists.poke({ email: req.user.email, workspace: "" }),
    });
    homeTrees.noteWatchReset();
    res.on("close", homeTrees.noteWatchReset);
  } catch (err) {
    console.error("[/api/home/events]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "events failed",
      });
    }
  }
});

/** The iPad Write panel sends `{ workspace: "write", origin: "write" }`. */
function writeAgentBody(body) {
  const ws = String(body?.workspace || "").trim().toLowerCase();
  const origin = String(body?.origin || "").trim().toLowerCase();
  return ws === "write" || origin === "write";
}

app.post("/api/home/agent/start", requireHomeUser, async (req, res) => {
  try {
    const result = await startAgent(
      req.user.email,
      writeAgentBody(req.body)
        ? { workspace: "write", origin: "write", model: "write", ...syncOpts(req.body) }
        : { app: true, modelChoice: req.body?.modelChoice, ...syncOpts(req.body) }
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/home/agent/start]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent start failed",
      ...publicErrorFields(err),
    });
  }
});

function sendVoiceError(res, err, label) {
  console.error(label, err);
  const status = Number(err.status) || 500;
  res.status(status).json({
    ok: false,
    error: status === 409 ? "busy" : err.message || "voice failed",
  });
}

async function sendVoiceAudio(req, res, id) {
  try {
    const result = await voiceAudio(req.user.email, id);
    if (!result?.bytes?.length) {
      res.status(404).json({ ok: false, error: "audio not found" });
      return;
    }
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("X-Sample-Rate", String(result.sampleRate || 24000));
    res.setHeader("Cache-Control", "no-store");
    res.send(result.bytes);
  } catch (err) {
    sendVoiceError(res, err, "[/api/home/agent/voice/audio]");
  }
}

app.post(
  "/api/home/agent/voice/recording",
  requireHomeUser,
  express.raw({ type: () => true, limit: "20mb" }),
  async (req, res) => {
    try {
      const payload = recordingPayload(req.body, req.headers["content-type"]);
      const result = await postVoiceRecording(
        req.user.email,
        payload.bytes.toString("base64"),
        payload.mime,
        req.headers["x-sample-rate"]
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json(result);
    } catch (err) {
      sendVoiceError(res, err, "[/api/home/agent/voice/recording]");
    }
  }
);

app.get("/api/home/agent/voice/state", requireHomeUser, async (req, res) => {
  try {
    const result = await voiceState(req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    sendVoiceError(res, err, "[/api/home/agent/voice/state]");
  }
});

app.get("/api/home/agent/voice/audio/:id", requireHomeUser, async (req, res) => {
  await sendVoiceAudio(req, res, req.params.id);
});

app.get("/api/home/agent/voice/audio", requireHomeUser, async (req, res) => {
  await sendVoiceAudio(req, res, req.query?.id);
});

app.post("/api/home/agent/voice/replies/:id/played", requireHomeUser, async (req, res) => {
  try {
    const result = await voicePlayed(req.user.email, req.params.id);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    sendVoiceError(res, err, "[/api/home/agent/voice/played]");
  }
});

app.post("/api/home/agent/voice/replies/:id/dismiss", requireHomeUser, async (req, res) => {
  try {
    const result = await voiceDismiss(req.user.email, req.params.id);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    sendVoiceError(res, err, "[/api/home/agent/voice/dismiss]");
  }
});

app.post(
  "/api/home/agent/message",
  requireHomeUser,
  async (req, res) => {
    try {
      const result = await postAgentMessage(req);
      res.setHeader("Cache-Control", "no-store");
      // Async run — returns immediately with status:running; clients poll /state.
      res.status(202).json(result);
    } catch (err) {
      console.error("[/api/home/agent/message]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "agent message failed",
        ...publicErrorFields(err),
      });
    }
  }
);

app.post(
  "/api/home/agent/interrupt-queued",
  requireHomeUser,
  async (req, res) => {
    try {
      const result = await promoteQueuedTurn(
        req.body?.sessionId,
        req.user.email,
        req.body?.queueId,
        syncOpts(req.body)
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json(result);
    } catch (err) {
      console.error("[/api/home/agent/interrupt-queued]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "agent interrupt failed",
      });
    }
  }
);

app.get("/api/home/agent/state", requireHomeUser, async (req, res) => {
  try {
    const result = await getAgentState(
      req.query?.sessionId,
      req.user.email,
      syncOpts(req.query)
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/state]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent state failed",
    });
  }
});

app.get("/api/home/agent/model-options", requireHomeUser, modelOptionsRoute());

app.get("/api/home/agent/active", requireHomeUser, async (req, res) => {
  try {
    const result = await getActiveAgent(req.user.email, syncOpts(req.query));
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/active]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent active failed",
    });
  }
});

app.get("/api/home/agent/running", requireHomeUser, async (req, res) => {
  try {
    const result = await getRunningAgents(req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/running]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent running failed",
    });
  }
});

app.get("/api/home/agent/chats", requireHomeUser, async (req, res) => {
  try {
    const origin = String(req.query?.origin || "").trim().toLowerCase();
    const opts = origin === "write" ? { origin } : {};
    const result =
      req.query?.since == null
        ? await listAgentChatsWithDrafts(req.user.email, opts)
        : await agentLists.read({ email: req.user.email, ...opts }, req.query.since);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/chats]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent chats failed",
    });
  }
});

app.post("/api/home/agent/warm", requireHomeUser, async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await warmAgent(req.body?.sessionId, req.user.email));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message || "agent warm failed" });
  }
});

app.post("/api/home/agent/resume", requireHomeUser, async (req, res) => {
  try {
    const result = await resumeAgent(
      req.body?.sessionId,
      req.user.email,
      {
        ...(writeAgentBody(req.body) ? { workspace: "write" } : {}),
        ...syncOpts(req.body),
      }
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/home/agent/resume]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent resume failed",
    });
  }
});

app.post("/api/home/agent/read", requireHomeUser, async (req, res) => {
  try {
    const result = await markAgentChatRead(req.body?.sessionId, req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/read]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent read failed",
    });
  }
});

app.post("/api/home/agent/stop", requireHomeUser, async (req, res) => {
  try {
    const result = await stopAgent(req.body?.sessionId, req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/home/agent/stop]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent stop failed",
    });
  }
});

attachChatDraftRoutes(app, {
  prefix: "/api/home/agent",
  guard: requireHomeUser,
});

app.get("/api/home/agent/file", requireHomeUser, async (req, res) => {
  try {
    const file = await resolveChatUploadFile(
      req.user.email,
      "",
      req.query?.sessionId,
      req.query?.name
    );
    await sendContextFile(res, file);
  } catch (err) {
    console.error("[/api/home/agent/file]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "file failed",
      });
    }
  }
});

app.get("/api/jype/data", requireJypeUser, async (req, res) => {
  try {
    const tree = await readHomeTree(req.user.email, JYPE_WS);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...tree, workspace: "jype" });
  } catch (err) {
    console.error("[/api/jype/data]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "jype data failed",
    });
  }
});

app.get("/api/jype/celebration/:siteId", async (req, res) => {
  try {
    const state = await readCelebrationState(req.params.siteId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, siteId: req.params.siteId, ...state });
  } catch (err) {
    console.error("[/api/jype/celebration GET]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "celebration read failed",
    });
  }
});

app.post("/api/jype/celebration/:siteId/sign", requireJypeUser, async (req, res) => {
  try {
    const result = await toggleCelebrationSign(req.params.siteId, req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, siteId: req.params.siteId, ...result });
  } catch (err) {
    console.error("[/api/jype/celebration sign]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "celebration sign failed",
    });
  }
});

app.get("/api/jype/file", requireJypeUser, async (req, res) => {
  try {
    const file = await resolveContextFile(req.user.email, {
      scope: req.query?.scope,
      id: req.query?.id,
      classId: req.query?.classId,
      projectId: req.query?.projectId,
      name: req.query?.name,
      source: req.query?.source,
      path: req.query?.path,
      rel: req.query?.rel,
      workspace: "jype",
    });
    await sendContextFile(res, file);
  } catch (err) {
    console.error("[/api/jype/file]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "file failed",
      });
    }
  }
});

app.patch("/api/jype/todo/:id/done", requireJypeUser, async (req, res) => {
  try {
    const done = Boolean(req.body?.done);
    const classId =
      req.body?.classId != null && String(req.body.classId).trim() !== ""
        ? String(req.body.classId).trim()
        : req.query?.classId != null && String(req.query.classId).trim() !== ""
          ? String(req.query.classId).trim()
          : null;
    const projectId =
      req.body?.projectId != null && String(req.body.projectId).trim() !== ""
        ? String(req.body.projectId).trim()
        : req.query?.projectId != null && String(req.query.projectId).trim() !== ""
          ? String(req.query.projectId).trim()
          : null;
    const props = await setTodoDone(req.user.email, req.params.id, done, {
      classId,
      projectId,
      workspace: "jype",
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      id: req.params.id,
      classId: classId || null,
      projectId: projectId || null,
      todo: props,
    });
  } catch (err) {
    console.error("[/api/jype/todo/done]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "todo update failed",
    });
  }
});

app.post("/api/jype/project/:id/opened", requireJypeUser, async (req, res) => {
  try {
    const result = await markProjectOpened(req.user.email, req.params.id, JYPE_WS);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/jype/project/opened]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "project open failed",
    });
  }
});

app.patch(
  "/api/jype/todo/:id/capsule/:capsuleId/vote",
  requireJypeUser,
  async (req, res) => {
    try {
      const classId =
        req.body?.classId != null && String(req.body.classId).trim() !== ""
          ? String(req.body.classId).trim()
          : req.query?.classId != null && String(req.query.classId).trim() !== ""
            ? String(req.query.classId).trim()
            : null;
      const projectId =
        req.body?.projectId != null && String(req.body.projectId).trim() !== ""
          ? String(req.body.projectId).trim()
          : req.query?.projectId != null &&
              String(req.query.projectId).trim() !== ""
            ? String(req.query.projectId).trim()
            : null;
      const vote = Object.prototype.hasOwnProperty.call(req.body || {}, "vote")
        ? req.body.vote
        : null;
      const props = await setCapsuleVote(
        req.user.email,
        req.params.id,
        req.params.capsuleId,
        vote,
        { classId, projectId, workspace: "jype" }
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        id: req.params.id,
        capsuleId: req.params.capsuleId,
        classId: classId || null,
        projectId: projectId || null,
        todo: props,
      });
    } catch (err) {
      console.error("[/api/jype/todo/capsule/vote]", err);
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "capsule vote failed",
      });
    }
  }
);

app.get("/api/jype/events", requireJypeUser, (req, res) => {
  try {
    attachHomeEvents(req, res, req.user.email, {
      ...JYPE_WS,
      sync: wantsSyncStream(req.query),
      onChatFile: () => agentLists.poke(JYPE_WS),
    });
    homeTrees.noteWatchReset();
    res.on("close", homeTrees.noteWatchReset);
  } catch (err) {
    console.error("[/api/jype/events]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "events failed",
      });
    }
  }
});

app.post("/api/jype/agent/start", requireJypeUser, async (req, res) => {
  try {
    const result = await startAgent(req.user.email, {
      ...JYPE_WS,
      app: true,
      modelChoice: req.body?.modelChoice,
      ...syncOpts(req.body),
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/jype/agent/start]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent start failed",
      ...publicErrorFields(err),
    });
  }
});

app.post("/api/jype/agent/message", requireJypeUser, async (req, res) => {
  try {
    const result = await postAgentMessage(req, "jype");
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(result);
  } catch (err) {
    console.error("[/api/jype/agent/message]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent message failed",
      ...publicErrorFields(err),
    });
  }
});

app.post("/api/jype/agent/interrupt-queued", requireJypeUser, async (req, res) => {
  try {
    const result = await promoteQueuedTurn(
      req.body?.sessionId,
      req.user.email,
      req.body?.queueId,
      syncOpts(req.body)
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(result);
  } catch (err) {
    console.error("[/api/jype/agent/interrupt-queued]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent interrupt failed",
    });
  }
});

app.get("/api/jype/agent/state", requireJypeUser, async (req, res) => {
  try {
    const result = await getAgentState(
      req.query?.sessionId,
      req.user.email,
      syncOpts(req.query)
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/state]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent state failed",
    });
  }
});

app.get("/api/jype/agent/model-options", requireJypeUser, modelOptionsRoute("jype"));

app.get("/api/jype/agent/active", requireJypeUser, async (req, res) => {
  try {
    const result = await getActiveAgent(req.user.email, {
      ...JYPE_WS,
      ...syncOpts(req.query),
    });
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/active]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent active failed",
    });
  }
});

app.get("/api/jype/agent/running", requireJypeUser, async (req, res) => {
  try {
    const result = await getRunningAgents(req.user.email, JYPE_WS);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/running]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent running failed",
    });
  }
});

app.get("/api/jype/agent/chats", requireJypeUser, async (req, res) => {
  try {
    const result =
      req.query?.since == null
        ? await listAgentChatsWithDrafts(req.user.email, JYPE_WS)
        : await agentLists.read({ email: req.user.email, ...JYPE_WS }, req.query.since);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/chats]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent chats failed",
    });
  }
});

app.post("/api/jype/agent/warm", requireJypeUser, async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json(await warmAgent(req.body?.sessionId, req.user.email));
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message || "agent warm failed" });
  }
});

app.post("/api/jype/agent/resume", requireJypeUser, async (req, res) => {
  try {
    const result = await resumeAgent(req.body?.sessionId, req.user.email, {
      ...JYPE_WS,
      ...syncOpts(req.body),
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/jype/agent/resume]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent resume failed",
    });
  }
});

app.post("/api/jype/agent/read", requireJypeUser, async (req, res) => {
  try {
    const result = await markAgentChatRead(
      req.body?.sessionId,
      req.user.email,
      JYPE_WS
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/read]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent read failed",
    });
  }
});

app.post("/api/jype/agent/stop", requireJypeUser, async (req, res) => {
  try {
    const result = await stopAgent(req.body?.sessionId, req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/jype/agent/stop]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent stop failed",
    });
  }
});

attachChatDraftRoutes(app, {
  prefix: "/api/jype/agent",
  guard: requireJypeUser,
  workspace: "jype",
});

app.get("/api/jype/agent/file", requireJypeUser, async (req, res) => {
  try {
    const file = await resolveChatUploadFile(
      req.user.email,
      "jype",
      req.query?.sessionId,
      req.query?.name
    );
    await sendContextFile(res, file);
  } catch (err) {
    console.error("[/api/jype/agent/file]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "file failed",
      });
    }
  }
});

/**
 * Fitness / gym — gated to the operator (same full-access set).
 */
function requireFitnessUser(req, res, next) {
  requireAuth(req, res, () => {
    if (!isFitnessUser(req.user?.email)) {
      res.status(403).json({ ok: false, error: "forbidden" });
      return;
    }
    next();
  });
}

app.get("/api/fitness/data", requireFitnessUser, async (req, res) => {
  try {
    await ensureFitnessUser(req.user.email);
    const tree = await readFitnessTree(req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...tree });
  } catch (err) {
    console.error("[/api/fitness/data]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "fitness data failed",
    });
  }
});

app.post("/api/fitness/entries", requireFitnessUser, async (req, res) => {
  try {
    const machineId = String(req.body?.machineId || "").trim();
    let weights = req.body?.weights;
    if (!Array.isArray(weights) && req.body?.weight != null) {
      weights = [req.body.weight];
    }
    const result = await appendFitnessEntries(
      req.user.email,
      machineId,
      weights,
      { at: req.body?.at }
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/fitness/entries]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "fitness entry failed",
    });
  }
});

app.get("/api/fitness/events", requireFitnessUser, (req, res) => {
  try {
    attachFitnessEvents(req, res, req.user.email);
    homeTrees.noteWatchReset();
    res.on("close", homeTrees.noteWatchReset);
  } catch (err) {
    console.error("[/api/fitness/events]", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        ok: false,
        error: err.message || "events failed",
      });
    }
  }
});

app.post("/api/fitness/agent/start", requireFitnessUser, async (req, res) => {
  try {
    const result = await startFitnessAgent(req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[/api/fitness/agent/start]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent start failed",
    });
  }
});

app.post("/api/fitness/agent/message", requireFitnessUser, async (req, res) => {
  try {
    const result = await messageFitnessAgent(
      req.body?.sessionId,
      req.user.email,
      req.body?.message,
      {
        machineId: req.body?.machineId,
        machineName: req.body?.machineName,
      }
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/fitness/agent/message]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent message failed",
    });
  }
});

app.post("/api/fitness/agent/stop", requireFitnessUser, async (req, res) => {
  try {
    const result = await stopFitnessAgent(req.body?.sessionId, req.user.email);
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[/api/fitness/agent/stop]", err);
    res.status(err.status || 500).json({
      ok: false,
      error: err.message || "agent stop failed",
    });
  }
});

attachStudyRoutes(app);
attachWriteRoutes(app, { startAgent, messageAgent });

app.use((_req, res) => {
  res.status(404).json({ ok: false, error: "not found" });
});

/** Keep Age in yan.md current (birthday rollover while server is up). */
const AGE_SYNC_MS = 60 * 60 * 1000;
async function runAgeSync() {
  try {
    const result = await syncYanAgeAndPublish();
    if (result.updated) invalidateYanMarkdownCache();
  } catch (err) {
    console.error("[yan-age] scheduled sync failed", err);
  }
}

// A Cursor SDK call can reject outside any awaited promise (HTTP 503, API key
// exchange reset). Log it instead of letting one network blip restart the server
// and kill the nightly jobs running in it.
process.on("unhandledRejection", (reason) => {
  console.error("[yanylevin-server] unhandled rejection", reason);
});

app.listen(PORT, HOST, () => {
  console.log(
    `[yanylevin-server] listening on http://${HOST}:${PORT} (auth=${authConfigured() ? "configured" : "missing"})`
  );
  ensureAppBuildToken().catch((err) => {
    console.error("[app-build] token", err instanceof Error ? err.message : err);
  });
  // SERVER_SCHEDULERS=0: a second copy for local testing. No jobs, pollers,
  // or local IPC socket, so it cannot double-run what the live API runs.
  const schedulersOn = String(process.env.SERVER_SCHEDULERS || "1") !== "0";
  if (agentWorkerInProcess()) {
    if (schedulersOn) {
      startInProcessAgentSchedulers().catch((err) =>
        console.error("[agent] in-process schedulers", err)
      );
    }
  } else {
    startAgentWorkerBridge({
      onAttach: () => {
        notifyHomeResync();
        agentLists.pokeAll();
      },
    });
    ensureAgentWorker().catch((err) => console.error("[agent-worker] ensure", err));
    startAgentWorkerWatchdog();
  }
  if (schedulersOn) {
    startStudioSourceLoop();
    startDailyBriefingScheduler();
    startApStudyScheduler();
    startLocationHistoryScheduler();
    startLocationEnrichmentScheduler();
    startHealthTakeawaysScheduler();
    startCanvasSyncScheduler();
    startChatTitleRefreshScheduler();
    startLifeStateCleanupScheduler();
    startContextSynthesisScheduler();
    startLocationBrainScheduler();
    startHealthBrainScheduler();
    startFactCheckScheduler();
    startLifeStateScheduler();
    startHomeAgentScheduler();
    startGradeWatchScheduler();
    startLocalIpc();
    startAppleMailFileScheduler();
    startCalendarReconcileScheduler();
    startSchoolMailCalendarScheduler();
    startTeamsChannelCalendarScheduler();
    onOnedriveSnapshotWrote(() => homeTrees.invalidate());
    startOnedriveSnapshotLoop(process.env.OWNER_EMAIL || "you@example.com");
  }
});

