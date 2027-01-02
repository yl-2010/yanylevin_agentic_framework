/**
 * Agent sessions for the Personal Agent, one T3 Claude thread each
 * (iOS Chat tab / /home chat). Local-only — never cloud runtime.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, basename, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isHomeUser, resolveNowScheduleContext } from "./home-data.js";
import { notifyHomeClients, onHomeNotify } from "./home-events.js";
import {
  anyoneKey,
  personKey,
  samePerson,
  promptSender,
  senderFromRecord,
  withWriter,
  SUBAGENT_RULE,
  subagentLimitText,
  subagentTurnLine,
  SECRET_RULE,
  VAULT_RULE,
} from "./subagent-rules.js";
import {
  hasSeveralSenders,
  isMessageRow,
  messageSender,
  isSubagentRow,
  LEDGER_HEAD,
  opensTurn,
  OWNER_FIRST_RULE,
  quoteLines,
  askersText,
  senderLabel,
  UNKNOWN_NAME,
  senderLine,
  senderRecord,
  WHO_SAID_RULE,
  whoSaidWhat,
  withSenderLines,
} from "./message-sender.js";
import {
  addSubagentTask,
  changeSubagentTasks,
  clip,
  latestTask,
  noteWriter,
  MAX_WAKE_TRIES,
  nextWake,
  replayedResult,
  resultRowText,
  runningSubagents,
  SUBAGENT_SELF_RULE,
  subagentTask,
  subagentTaskNote,
  subagentTasks,
  subagentToolSpecs,
  unsettledSubagents,
  untoldNote,
  waitingResults,
  WAKE_BYTES,
  wakeNote,
  wakeText,
} from "./subagents.js";
import { chatRevision, compareRevision, createChatPublisher, revisionToken } from "./chat-sync.js";
import { canonicalizeEmail, isJypeAccessEmail, isFullAccessEmail, OWNER_EMAIL as YAN_EMAIL } from "./identity.js";
import { usageCreditTools } from "./usage-credit-tools.js";
import { logSdkResult, personFromEmail, personFromGuest } from "./usage-log.js";
import { askerOfThread, noteTurn, personOfChat, personOfThread } from "./usage-people.js";
import { saveSubagentLimits } from "./subagent-limits.js";
import { rememberToolSchemas } from "./t3-agent-tools.js";
import { readVaultAccess, saveVaultAccess } from "./vault-access.js";
import {
  browserCustomTools,
  closeAgentBrowser,
} from "./agent-browser.js";
import {
  followT3Message,
  isDisabledCursorProviderError,
  isLegacyCursorAgentId,
  loadT3ChatSendEvents,
  resumeT3LocalAgent,
  setT3DelegateHoldHook,
  t3ThreadHasLiveRun,
  t3ThreadIsWorking,
  transcriptAlreadyHasLine,
} from "./t3-runtime.js";
import {
  forgetDelegateWatch,
  listDelegateWatches,
  rememberDelegateWatch,
} from "./delegate-watch.js";
import {
  BACKGROUND_CUT_REPLY,
  blockAnswer,
  blockChoices,
  blockedNote,
  blockNotice,
  blockReport,
  CUT_REPLY,
  QUESTION_REPLY,
  STOPPED_REPLY,
  stopReply,
  resumeChoice,
  resumeNote,
  transcriptNote,
  wireBlock,
} from "./cut-off.js";
import { closeOpenTurn, listOpenTurns, noteOpenTurn } from "./open-turns.js";
import { EARLIER_UPDATE_RULE, REPLY_STYLE_BLOCK, UPDATE_RULE, updatesAreChosen } from "./reply-style.js";
import { writeCanvasTools } from "./write-canvas-tools.js";
import {
  JYPE_MEMBERS,
  jypeEmailForSlug,
  jypeGivenName,
  normalizeJypeWorkspace,
  originIsJypeThread,
} from "./jype.js";
import {
  CODE_RULE,
  FILE_LINK_RULE,
  JOKES_STAY_RULE,
  MATH_RULE,
  PAGE_RULE,
  SIGNATURE_RULE,
  SPEAKER_RULE,
  TELL_RULE,
  USAGE_RULE,
  appTurnLine,
} from "./prompt-rules.js";
import {
  isCloudTimeout,
  isTransientCloudError,
  preferCloudBackup,
} from "./cloud-storage-io.js";
import { BRAIN_DIR, chatHistoryAbsDir, homeDataDir, JYPE_DIR, PERSONAL_PROJECTS } from "./onedrive-projects.js";
import { gitAddCommitPush } from "./git-publish.js";
import { encodeHomeRouteId } from "./home-route-id.js";
import { accountSpeaker, enqueueBrainExtraction, mentionSpeaker } from "./brain-extraction.js";
import { parseLocationPayload } from "./phone-location.js";
import { formatCalendarLiveLines } from "./calendar-cli.js";
import { formatCanvasLiveLine } from "./canvas-sync.js";
import {
  applyChatWorkingStatus,
  fallbackChatTitle,
  isSubagentId,
  newSubagentId,
  listChatHistory,
  blockIsOpen,
  listChatHistoryFiles,
  loadChatHistory,
  moveChatHistory,
  parseChatHistoryMessages,
  parseChatHistoryMeta,
  markChatHistoryRead,
  patchChatHistoryDeferHide,
  patchChatHistoryScheduledEnd,
  patchChatHistoryVisibility,
  persistChatHistory,
  resolveChatStarter,
  sanitizeChatOrigin,
  sanitizeSessionId,
  sanitizeWriteId,
  normalizeChatFiles,
  scheduledTaskFromUserMessage,
  splitChatMessageFiles,
  safeChatFileName,
  channelOriginIsGroup,
  routerListTitle,
  routerTitleOrigin,
  withRoleTitlePrefix,
  withVoiceTitlePrefix,
  stripVoiceRecordingNote,
  voiceRecordingLine,
  withVoiceRecordingNote,
  EPHEMERAL_HIDE_MS,
} from "./home-chat-history.js";
import { enqueueChatTitle, isStubChatTitle, titleSeedFromUserMessage } from "./chat-title.js";
import { execFile } from "node:child_process";
import {
  VOICE_TURN_NOTE,
  attachVoiceUserMessage,
  bindVoiceUtterance,
  onVoiceTurnFinished,
  onVoiceUtteranceDropped,
  publishVoiceReply,
  registerVoiceSessions,
  setVoiceThreadsProbe,
  replaceVoiceUserText,
  speakableText,
  takeVoiceTextBeforeSend,
  voiceSummaryLine,
} from "./voice-agent.js";
import {
  cleanAskedBy,
  formatScheduledSystemBlock,
  frequentCheckIds,
  isQuietScheduledReply,
  nextRepeatRun,
  deliverScheduledInstagram,
  deliverScheduledTikTok,
  readFutureAgent,
  resolveScheduleHistory,
  scheduleFutureAgent,
  updateFutureAgent,
  futureAgentChoice,
} from "./future-agents.js";
import { createFutureAgentScheduler } from "./future-agent-scheduler.js";
import {
  formatWidgetsAsFences,
  parseAgentReply,
} from "./chat-widgets.js";
import { recentThread } from "./imessage-read.js";
import {
  logIMessageIfAlreadyInThread,
  sendIMessage,
  takeIMessageReplyFiles,
} from "./imessage-send.js";
import {
  applyAgentSentFooter,
  formatIMessageOriginBlock,
  formatIMessageThreadPreview,
  AGENTG_OFF_REPLY,
  agentgIsOff,
  effectiveMentionCommand,
  messageMentionCommand,
  messagesInOriginChat,
  normalizeIMessageOrigin,
  POSTED_TEXT_LINE,
  stripAgentSentFooter,
  guestCallerLines,
} from "./imessage-mention.js";
import {
  formatTikTokOriginBlock,
  formatTikTokThreadPreview,
  normalizeTikTokOrigin,
} from "./tiktok-mention.js";
import { holdingRestart } from "./restart-hold.js";
import { runSchoolTeams, sendTeamsMessage } from "./school-teams.js";
import {
  formatTeamsOriginBlock,
  formatTeamsThreadPreview,
  jypeScheduleLine,
  normalizeTeamsOrigin,
} from "./teams-mention.js";
import {
  commandIsUncapped,
  copyModelSpec,
  formatGuestUserBubble,
  GUEST_HAIKU_SPEC,
  GUEST_SONNET_SPEC,
  mentionModelSpec,
  dmPersonName,
  getCachedPeople,
  guestRunModels,
  knownGuestSlug,
  lostMentionCharges,
  mentionWasAnswered,
  noteMentionCharges,
  personLabelForHandle,
  platformLabel,
  settleCharge,
} from "./guest-agent.js";
import {
  claudeIdFromEnv,
  claudeModelSpec,
  OPUS_56_HIGH_SPEC,
  remapStoredModelSpec,
  SONNET_MEDIUM_SPEC,
} from "./claude-models.js";
import { deliverGuestRateLimit } from "./guest-agent.js";
import {
  AFTER_BLOCK_CHOICE,
  choiceFromLock,
  choiceFromSpec,
  choiceToLock,
  lostAppTurns as lostChargedTurns,
  modelOptions,
  openAppTurn,
  pendingAppTurn,
  rejectedReply,
  requireModelLeft,
  resolveChoice,
  scheduleChoice,
  SCHEDULE_EFFORTS,
  SCHEDULE_MODELS,
  senderKey,
  settleAppTurn,
  specForChoice,
  unavailableReply,
} from "./chat-models.js";
import { isModelOverloaded, isModelRejection, isProviderErrorLine } from "./model-rejection.js";
import {
  AGENT_MAIL_RULE,
  agentMailInterrupts,
  formatAgentMailBubble,
  incomingMailEffects,
  MAIL_WAITS,
  mailTurnNote,
  redirectNote,
  routerThreadLines,
  routerToolAllowed,
  UNSURE_NOTE,
  earlierWorkNote,
  rolePrompt,
  unpinRouterForMention,
  THREAD_DOES_ITS_WORK,
} from "./agent-mail.js";
import {
  routerKey,
  readRouter,
  writeRouter,
} from "./agent-routers.js";
import { callingThreadKeys, registerCallingThread } from "./calling-thread.js";
import { channelHadSend } from "./channel-send-log.js";
import {
  INTERACTIVE_FALLBACK_DELAYS_MS,
  INTERACTIVE_MODEL_DELAYS_MS,
  WORKING_LABEL_DEFAULT,
  createLocalAgent,
  resumeLocalAgent,
  disposeLocalAgent,
  recreateLocalAgent,
  runWithModelFallback,
  workingLabelForAttempt,
  isAgentBusyError,
  isCapacityFailure,
  sendLocalAgentTurn,
} from "./agent-turns.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const YAN = promptSender({ email: YAN_EMAIL });
export const PA_ERROR_REPLY =
  "The personal agent hit an error. Try again in a minute.";

/** @typedef {{ role: 'user'|'assistant', content: string, queued?: boolean, queueId?: string, widgets?: object[], files?: { name: string, mimeType: string }[], at?: string, endOfTurn?: boolean, scratch?: boolean, mailFrom?: string, from?: import("./message-sender.js").MessageSender, resume?: ResumeMark, blocked?: BlockMark, kept?: boolean, wake?: boolean, subagentResults?: import("./home-chat-history.js").SubagentResult[] }} ChatMessage
 * wake: where a turn that a subagent's result started begins. No client gets it.
 * subagentResults: the row says that a subagent finished, see isSubagentRow.
 * from: who the server says sent it, see message-sender.js
 * kept: said before a cut. What comes after the cut does not replace it. */
/** @typedef {import("./home-chat-history.js").ResumeMark} ResumeMark */
/** @typedef {import("./home-chat-history.js").BlockMark} BlockMark */

/**
 * Prepared agent turn (active or waiting in turnQueue).
 * prompt is the full text; promptPlan (app/channel turns) lets the send pick
 * full vs delta against session.lastSentContext at send time.
 * @typedef {{
 *   prompt: string,
 *   promptPlan?: { system: string, channel: string, live: { clock: string, schedule: string, client: string, appendix: string }, turn: string, rules?: string, said?: string },
 *   images: { data: string, mimeType: string }[],
 *   model: ModelSelection,
 *   normalized: string,
 *   nowContext: object|null,
 *   attachmentCount: number,
 *   sessionAttachmentCount: number,
 *   bubble: string,
 *   files?: { name: string, mimeType: string }[],
 *   queueId?: string,
 *   interrupted?: boolean,
 *   scratch?: boolean,
 *   voiceUtteranceId?: string,
 *   imessageDeliverFinal?: boolean,
 *   teamsDeliverFinal?: boolean,
 *   channelNudge?: boolean,
 *   channelWatchSince?: number,
 *   mailFrom?: string,
 *   app?: import("./chat-models.js").AppTurn|null,
 *   charges?: MentionCharge[],
 *   promptSender?: import("./subagent-rules.js").PromptSender,
 *   from?: import("./message-sender.js").MessageSender, promptSender as it is saved with the message
 *   subagentLimits?: string[], the lines that hold the sender back
 *   sender?: string,
 *   speaker?: import("./brain-extraction.js").Speaker|null,
 *   creditsGiven?: Set<string>,
 *   asker?: string,
 *   openId?: string,
 *   ui?: Record<string, unknown>|null,
 *   choice?: import("./chat-models.js").ModelChoice|null,
 *   follow?: { thread: string, sentAt: number },
 *   resume?: ResumedTurn,
 *   work?: ServerWork,
 *   untold?: import("./subagents.js").SubagentTask[],
 * }} TurnOpts
 *
 * work: the server started this turn, not a message of a person. A task for a
 *   subagent, or a wake with the results of some.
 * untold: subagents that ended without a wake. This turn says so.
 * @typedef {{ sender?: import("./subagent-rules.js").PromptSender, ownerWork: boolean }} TurnWork see turnWork
 * @typedef {{
 *   ownerWork: boolean,
 *   wake?: string,
 *   kind?: string,
 *   owed?: boolean,
 *   serverSends?: boolean,
 *   since?: number,
 *   answered?: boolean,
 *   model?: ModelSelection|null,
 * }} ServerWork
 *   ownerWork: it is part of Yan's own request. wake: the id of a wake.
 *   kind, owed, serverSends, since, answered, model: as in SubagentTask.
 *
 * sender: verified email of the person whose message this turn answers. Empty
 * when the server did not see one, such as mail, a wake or a restart.
 * speaker: who wrote that message, guests included, for what memory saves from
 * it. Empty in the same cases, and then memory saves nothing.
 * app: a person typed this in the web or app chat, with their model choice.
 * asker: whoever typed it there, also in a Write chat, which has no app. Only
 * they get a Resume button when the reply is cut off.
 * openId: its row in open-turns.js.
 * ui: the web page it was sent from, for its Resume button. See sentPage.
 * follow: the model already has the message, and the worker that sent it died.
 * charges: what the mentions this turn answers were charged. Emptied when they
 * are settled or passed on. See closeTurnCharges.
 *
 * A turn that goes on with one that was cut off. kind, since and threads are
 * the ones of its ResumeMark. sent: the message in the chat. partial: what the
 * chat shows of the reply. bareTurn: the prompt without the message, for a
 * session that has it already.
 * @typedef {{
 *   kind?: "cut"|"background",
 *   since?: number,
 *   threads?: string[],
 *   sent?: ChatMessage,
 *   partial?: string,
 *   bareTurn?: string,
 * }} ResumedTurn
 * @typedef {import("./guest-agent.js").MentionCharge} MentionCharge
 */

/**
 * @typedef {{
 *   agent: any,
 *   email: string,
 *   workspace?: string,
 *   starter?: string,
 *   createdAt: number,
 *   lastUsedAt: number,
 *   uploads: StagedFile[],
 *   uploadDirRel: string|null,
 *   messages: ChatMessage[],
 *   status: 'idle'|'running'|'error',
 *   workingLabel?: string|null,
 *   runPromise: Promise<void>|null,
 *   turnQueue: TurnOpts[],
 *   replayUiTranscript?: boolean,
 *   activeRun?: any,
 *   interrupting?: boolean,
 *   steered?: boolean, the live turn stepped aside and its subagents go on
 *   steering?: boolean|"always", interrupting for a new message, so subagents may go on. always: so does the step it is on
 *   pendingNavigate?: Omit<HomeNavigate, 'id'>|null,
 *   navigate?: HomeNavigate|null,
 *   imessageOrigin?: object|null,
 *   imessageDeliverFinal?: boolean,
 *   teamsOrigin?: object|null,
 *   teamsDeliverFinal?: boolean,
 *   lastChannelProgressText?: string,
 *   activeTurnId?: string,
 *   guestCaller?: object|null,
 *   ephemeralPinned?: boolean,
 *   scheduledKickoff?: boolean, its scheduled run is under way
 *   scheduledWaits?: boolean, that run goes on in its subagents
 *   appSpoke?: boolean,
 *   agentDeferHide?: boolean,
 *   channelReplyOwed?: ''|'imessage'|'teams',
 *   role?: ''|'router'|'thread',
 *   cursorAgentId?: string,
 *   projectedTailSynced?: boolean,
 *   tailCheckedAt?: number,
 *   freshAgent?: boolean,
 *   warming?: Promise<any>|null,
 *   routerSessionId?: string,
 *   modelLock?: ''|'composer'|'grok'|'grok-fast',
 *   modelChoices?: Record<string, import("./chat-models.js").ModelChoice>,
 *   pendingApp?: import("./chat-models.js").AppTurn|null,
 *   pendingVoiceChoice?: import("./chat-models.js").ModelChoice|null,
 *   pendingSender?: string, who sent pendingMention, as TurnOpts.sender
 *   pendingSpeaker?: import("./brain-extraction.js").Speaker|null, the same, as TurnOpts.speaker
 *   pendingPerson?: string, the same, by the name their use counts under
 *   person?: string, who sent the chat's first message, by that name. See usagePerson
 *   pendingCharge?: MentionCharge|null, what pendingMention was charged
 *   owedCharges?: MentionCharge[], mentions whose turn ended before their answer. The next turn takes them
 *   promptSender?: import("./subagent-rules.js").PromptSender, who sent the prompt it is working on
 *   startedBy?: import("./subagent-rules.js").PromptSender|null, whose message began the work it is on. See runStarter
 *   speaker?: import("./brain-extraction.js").Speaker|null, who wrote the message it is working on, as TurnOpts.speaker
 *   resuming?: Set<string>, cut-off turns being resumed right now
 *   ownerWork?: boolean, what it is working on is Yan's own request, or one Yan approved.
 *   workId?: string, in a subagent, the record its turn works on, see turnWork
 *   subagentsLeft?: boolean, the newest run was let go with subagents still at work
 *   pendingFrom?: import("./subagent-rules.js").PromptSender|null, who sent pendingMention
 *   origin?: ''|'write',
 *   writePage?: string,
 *   writeBatch?: string,
 *   writeNotebook?: string,
 *   writeSection?: string,
 *   historyRoot?: string,
 *   routerKey?: string,
 *   threadSessionIds?: string[],
 *   waitingOnThreads?: boolean, a thread it started was working when its clients were last told
 *   listTitle?: string,
 *   forceListTitle?: boolean,
 *   voiceMode?: boolean,
 *   voiceHistory?: ''|'router'|'transcript'|'thread',
 *   voiceKeep?: boolean,
 *   voiceSpoken?: string,
 *   voiceSummary?: string,
 *   voicePublished?: string[],
 *   routerRelay?: boolean,
 *   routerMailBody?: string,
 *   routerPosted?: boolean,
 *   sid?: string, its id, set by the sessions map
 *   parentSessionId?: string, the thread that started this subagent
 *   parentTitle?: string,
 *   place?: string, a subagent's: the app its parent answers in
 *   claim?: string, the server turn being prepared. A message that interrupts takes it away
 *   asideRun?: any, the run that a message goes into, until its turn has started
 *   starting?: Promise<unknown>, a subagent's task on its way to the model
 *   stops?: number, how often its work was stopped. A message on its way in then does not start
 *   wakeAt?: number, not before then, after a wake that failed
 *   wakeCharges?: { key: string, charges: MentionCharge[], answered?: boolean }[], mentions whose answer waits for subagents. answered: the person has it already
 * }} Session
 */

/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const ephemeralHideTimers = new Map();
/** Chats that leave the list when the time after their scheduled run is up. */
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const scheduledLeaveTimers = new Map();

/**
 * One-shot home SPA / iOS stack target. Not stored in chat history.
 * @typedef {{
 *   id: string,
 *   view: 'home'|'class'|'project'|'todo'|'date'|'capsule'|'case',
 *   classId?: string,
 *   projectId?: string,
 *   todoId?: string,
 *   dateId?: string,
 *   capsuleId?: string,
 *   caseId?: string,
 *   caseSide?: string,
 * }} HomeNavigate
 */

/** @typedef {{ name: string, mimeType?: string, data?: string, sourcePath?: string, bytes?: number }} AttachmentInput */

/** Bytes already on disk (pre-uploaded draft files). Copied into the session dir. */
/** @typedef {{ name: string, mimeType?: string, size: number, path: string }} AttachmentSource */

/** @typedef {{ name: string, mimeType: string, relPath: string, absPath: string, bytes: number, isImage: boolean }} StagedFile */

/** @extends {Map<string, Session>} */
class SessionMap extends Map {
  /** @param {string} id @param {Session} session */
  set(id, session) {
    session.sid = id;
    return super.set(id, session);
  }
}
const sessions = new SessionMap();
registerVoiceSessions(sessions);
// Known from the start, so a chat that a guest opened still has it on Yan's turn.
rememberToolSchemas(usageCreditTools({ sender: YAN_EMAIL }));

/** Focused session id per user and workspace. Chat, JYPE, and Write each keep their own. */
/** @type {Map<string, string>} */
const activeByEmail = new Map();

/** Write tab focus bucket. Chat history files still live in the personal folder. */
export const WRITE_WORKSPACE = "write";
/** History modelLock that means WRITE_MODEL_SPEC. */
export const WRITE_MODEL_LOCK = "grok-fast";

/**
 * jype and write are separate focus keys. Anything else is the Chat tab.
 * @param {unknown} raw
 * @returns {'jype'|'write'|''}
 */
export function focusWorkspace(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "jype" || s === WRITE_WORKSPACE) return s;
  return "";
}

function sessionWorkspace(session) {
  return focusWorkspace(session?.workspace);
}

/**
 * A Write chat. Attachments do not move it off WRITE_MODEL_SPEC.
 * @param {object|null|undefined} session
 */
export function isWriteSession(session) {
  if (!session || typeof session !== "object") return false;
  if (sanitizeChatOrigin(session.origin) === "write") return true;
  if (session.modelLock === WRITE_MODEL_LOCK) return true;
  return focusWorkspace(session.workspace) === WRITE_WORKSPACE;
}

/**
 * Whose use a chat is, for as long as it lasts: whoever sent its first message.
 * What it starts, schedules or runs later is theirs too. A router's own use is
 * the owner's, whoever wrote the mention.
 * @param {object|null|undefined} session
 */
export function usagePerson(session) {
  if (session?.role === "router") return personFromEmail("");
  return session?.person || personFromEmail(session?.email);
}

/**
 * Who sent a message, by the name their use counts under.
 * @param {object} session
 * @param {{ app?: import("./chat-models.js").AppTurn|null, fromApp?: boolean, email?: string }} message
 */
function senderName(session, { app, fromApp, email }) {
  if (app?.person) return app.person;
  if (!fromApp && session.guestCaller) return personFromGuest(session.guestCaller);
  // A mention with no guest on it is the owner's own message.
  return personFromEmail(!fromApp && sessionHasChannel(session) ? "" : email);
}

/** Channel and person come from the poller that started the turn, not from the prompt text. */
export function usageKind(session, opts) {
  if (isSubagentId(session?.sid)) return latestTask(session.sid)?.kind || "personal-chat";
  if (opts?.work?.kind) return opts.work.kind;
  if (opts?.scheduledKickoff) return "future-agent";
  if (sessionWorkspace(session) === "jype") return "jype-agent";
  if (session?.teamsOrigin) return "teams-agent";
  if (session?.imessageOrigin) return "imessage-agent";
  if (session?.tiktokOrigin) return "tiktok-agent";
  if (session?.instagramOrigin) return "instagram-agent";
  return "personal-chat";
}

function focusKey(email, workspace) {
  const normalized = canonicalizeEmail(email);
  const ws = focusWorkspace(workspace);
  return ws ? `${ws}:${normalized}` : normalized;
}

/** History files for Write stay in the personal folder. Only jype has its own. */
function chatFileWorkspace(raw) {
  return focusWorkspace(raw) === "jype" ? "jype" : "";
}

/**
 * Which focus key a resume updates.
 * A Write chat opened from the Chat tab takes the Chat key.
 * The Write panel passes workspace write and leaves the Chat key alone.
 * @param {unknown} callerWorkspace
 * @param {unknown} liveWorkspace
 */
function resumeFocusTarget(callerWorkspace, liveWorkspace) {
  const caller = focusWorkspace(callerWorkspace);
  if (caller) return caller;
  if (focusWorkspace(liveWorkspace) === "jype") return "jype";
  return "";
}

function canUseAgent(email, workspace) {
  const normalized = canonicalizeEmail(email);
  if (normalizeJypeWorkspace(workspace) === "jype") {
    return isJypeAccessEmail(normalized);
  }
  return isHomeUser(normalized);
}

function canAccessSession(session, email) {
  const normalized = canonicalizeEmail(email);
  if (!session) return false;
  if (sessionWorkspace(session) === "jype") return isJypeAccessEmail(normalized);
  return session.email === normalized;
}

function notifyAgentClients(session, email, data) {
  const ws = sessionWorkspace(session);
  notifyHomeClients(email || session?.email, "change", {
    ...data,
    ...(ws ? { workspace: ws } : {}),
  });
}

/**
 * True while a thread this router started, or one under it, still has work.
 * Looked up each time, so nothing can be left on by a lost event.
 * @param {Session|undefined|null} session
 * @param {Set<string>} [seen]
 * @returns {boolean}
 */
function threadsWorking(session, seen = new Set()) {
  for (const id of Array.isArray(session?.threadSessionIds) ? session.threadSessionIds : []) {
    if (seen.has(id)) continue;
    seen.add(id);
    const thread = sessions.get(id);
    if (!thread) continue;
    if (ownWork(thread)) return true;
    if (threadsWorking(thread, seen)) return true;
  }
  return false;
}

/**
 * The main agent of a chat is at work. A result that is about to wake it counts,
 * so nothing blinks off between the subagent's end and that turn.
 * @param {Session} session
 */
function mainWorks(session) {
  return session.status === "running" || waitingResults(session.sid).length > 0;
}

/**
 * The agent waits for a command that only the person can end, such as a
 * sign-in. The turn is still open, but no client shows it as working.
 * @param {Session} session
 */
function waitsOnPerson(session) {
  return session.status === "running" && session.activeRun?.needsPerson?.() === true && !waitingResults(session.sid).length;
}

/** Its main agent, a message in its queue, or a subagent of it. @param {Session} session */
function ownWork(session) {
  return mainWorks(session) || queuedTurnCount(session) > 0 || runningSubagents(session.sid).length > 0;
}

/**
 * The status every client is shown. A chat is running until its main agent and
 * every subagent under it are done. session.status is only the main agent, and
 * it stays "running" while T3 has helpers of the Agent tool, or commands the
 * agent waits for, on the chat's own thread. For a router this adds the threads
 * it started.
 * @param {Session} session
 */
function shownStatus(session) {
  const main = mainWorks(session) && !waitsOnPerson(session);
  if (main || runningSubagents(session.sid).length || threadsWorking(session)) return "running";
  return restStatus(session);
}

/** The status of a main agent that is not at work. @param {Session} session */
function restStatus(session) {
  return waitsOnPerson(session) ? "idle" : session.status || "idle";
}

/** @param {Session} session */
function shownWorkingLabel(session) {
  if (session.status === "running" && !waitsOnPerson(session)) return session.workingLabel || null;
  return shownStatus(session) === "running" ? WORKING_LABEL_DEFAULT : null;
}

const oneLine = (text, max) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The same without the lines between its steps. They are for whoever opens it,
 * and no part of its report.
 * @param {Session} child
 * @param {string} since
 */
function sentSince(child, since) {
  const text = (row) => visibleAssistantReply(row.text).content.trim();
  const lines = loadT3ChatSendEvents(child.cursorAgentId);
  const sent = new Set(lines.filter((row) => row.chosen).map(text));
  const steps = new Set(lines.filter((row) => !row.chosen).map(text));
  return saidSince(child, since).filter((said) => sent.has(said) || !steps.has(said));
}

/** What a subagent said since it got its work, oldest first. @param {Session} child @param {string} since */
function saidSince(child, since) {
  const from = Date.parse(since);
  return (child.messages || [])
    .filter((m) => m.role === "assistant" && !(Date.parse(m.at || "") < from))
    .map((m) => String(m.content || "").trim())
    .filter(Boolean);
}

/**
 * The parts of a chat's state about its main agent and its subagents, for every
 * reply and event. docs/AGENT_SYNC.md has the contract.
 * @param {Session} session
 */
function subagentState(session) {
  const busy = (mainWorks(session) && !waitsOnPerson(session)) || threadsWorking(session);
  /** @type {Record<string, unknown>} */
  const out = {
    main: {
      status: busy ? "running" : restStatus(session),
      workingLabel: busy ? shownWorkingLabel(session) : null,
    },
    subagents: runningSubagents(session.sid).map((task) => {
      const child = sessions.get(task.childId);
      return {
        sessionId: task.childId,
        title: task.title,
        status: "running",
        workingLabel: (child && shownWorkingLabel(child)) || WORKING_LABEL_DEFAULT,
        startedAt: task.startedAt,
        lastUpdate: oneLine(child && saidSince(child, task.startedAt).pop(), 200) || null,
      };
    }),
  };
  if (isSubagentId(session.sid)) {
    out.parent = { sessionId: session.parentSessionId || "", title: session.parentTitle || "Chat" };
    out.subagent = { title: session.listTitle || "Subagent", status: latestTask(session.sid)?.status || "completed" };
  }
  return out;
}

/** The parts of a chat's state that are not messages. */
function syncMeta(session) {
  /** @type {Record<string, unknown>} */
  const meta = {
    status: shownStatus(session),
    workingLabel: shownWorkingLabel(session),
    queueLength: queuedTurnCount(session),
    ...subagentState(session),
  };
  const navigate = sessionNavigatePayload(session);
  if (navigate) meta.navigate = navigate;
  if (isWriteSession(session)) {
    meta.origin = "write";
    meta.workspace = WRITE_WORKSPACE;
    meta.modelLock = WRITE_MODEL_LOCK;
    if (session.writePage) meta.writePage = session.writePage;
    if (session.writeBatch) meta.writeBatch = session.writeBatch;
    if (session.writeNotebook) meta.notebookId = session.writeNotebook;
    if (session.writeSection) meta.sectionId = session.writeSection;
  }
  return meta;
}

/** @param {Session} session */
function sessionRevision(session) {
  return chatRevision(session, { messages: snapshotMessages, meta: syncMeta, status: shownStatus, extra: (row) => JSON.stringify(subagentState(row)) });
}

/** Sends `chat` to streams that asked for it. See docs/AGENT_SYNC.md. */
const chatEvents = createChatPublisher({
  find: (sid) => sessions.get(sid),
  revision: sessionRevision,
  send: (sid, session, payload) => {
    const ws = sessionWorkspace(session);
    notifyHomeClients(session.email, "chat", {
      sessionId: sid,
      ...payload,
      ...(ws ? { workspace: ws } : {}),
      owner: session.email,
    });
  },
});

/**
 * Look at a chat again, and at the chats that wait for it.
 * @param {string} sid
 */
function touchChat(sid) {
  chatEvents.touch(sid);
  const session = sessions.get(sid);
  touchRouterChat(session);
  // A subagent's label and last update are part of its parent's state.
  if (isSubagentId(sid) && session?.parentSessionId) touchChat(session.parentSessionId);
}

/**
 * A router waits for the threads it started. Tell its clients when that starts and
 * when the last one is done.
 * @param {Session|undefined|null} session
 */
function touchRouterChat(session) {
  const id = String(session?.routerSessionId || "");
  const router = id ? sessions.get(id) : null;
  if (!router || router === session) return;
  const waiting = threadsWorking(router);
  if (Boolean(router.waitingOnThreads) === waiting) return;
  router.waitingOnThreads = waiting;
  // The router's own turn sends its own events.
  if (router.status === "running") return;
  // This comes back through onHomeNotify, which looks one level up again.
  notifyTurnFinished(router, id, { status: shownStatus(router) });
}

// Every place that tells the older clients about a chat also gets it looked at
// here. A stop has no chat left to look at, so it is passed on as it is.
onHomeNotify((email, event, rawData) => {
  const data = /** @type {any} */ (rawData);
  if (event !== "change" || data?.source !== "agent" || !data.sessionId) return;
  if (data.status === "stopped" && !sessions.has(data.sessionId)) {
    notifyHomeClients(email, "chat", {
      sessionId: data.sessionId,
      status: "stopped",
      ...(data.workspace ? { workspace: data.workspace } : {}),
    });
    return;
  }
  touchChat(data.sessionId);
});

/**
 * The reply for a client that sent `rev`. It keeps its first `keep` messages
 * and puts `messages` after them.
 * @param {string} sid
 * @param {Session} session
 * @param {{ rev?: string }} sync
 * @param {{ always?: boolean }} [opts] always: never answer "unchanged"
 */
function syncedState(sid, session, sync, opts = {}) {
  const state = sessionRevision(session);
  const { unchanged, keep } = compareRevision(state, sync.rev);
  const rev = revisionToken(state);
  if (unchanged && !opts.always) return { ok: true, sessionId: sid, unchanged: true, rev };
  return { ok: true, sessionId: sid, rev, ...state.meta, keep, messages: state.rows.slice(keep) };
}

/**
 * True for an open chat whose agent has not started, so a client may ask for
 * it early. The first message starts it either way.
 * @param {Session} session
 */
function agentIsCold(session) {
  return Boolean(
    session.freshAgent &&
      !session.agent &&
      !session.warming &&
      session.status !== "running" &&
      !queuedTurnCount(session) &&
      session.role !== "router" &&
      !session.voiceMode
  );
}

/** An idle chat's late reply is looked for at most this often. */
const TAIL_CHECK_GAP_MS = 10_000;

/**
 * Look in T3 for a reply that landed after the turn, without making the reader
 * wait. A find saves the chat, which sends it out.
 * @param {string} sid
 * @param {Session} session
 */
function checkTailSoon(sid, session) {
  if (session.status === "running") return;
  const now = Date.now();
  if (now - (session.tailCheckedAt || 0) < TAIL_CHECK_GAP_MS) return;
  session.tailCheckedAt = now;
  setImmediate(() => {
    if (sessions.get(sid) !== session || session.status === "running") return;
    try {
      if (syncProjectedTail(session)) persistSessionHistory(sid, session);
    } catch (err) {
      console.error("[personal-agent] late reply", err);
    }
  });
}

const SESSION_TTL_MS = 60 * 60 * 1000;
const MAX_ATTACHMENTS = 16;
/** Per-file and per-message decoded caps. JSON+base64 is ~4/3 on the wire (~86MB at 64MB), under Express 100mb and Cloudflare ~100MB. */
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 64 * 1024 * 1024;
/** Inline images stop at ~20MiB; larger images still stage on disk, just skip inline. */
const MAX_GROK_IMAGE_BYTES = 20 * 1024 * 1024;
/** Max user messages waiting behind the in-flight Personal Agent turn. */
export const MAX_QUEUED_TURNS = 8;

/** Added to a queued turn's prompt when that turn is promoted into an interrupt. */
export const INTERRUPT_NOTE =
  "The user interrupted your previous work with a new message. Treat this as the current request. Disk changes from the cancelled turn may already be partial. Do not redo completed work unless asked.";

/** The same, when the turn goes on because subagents are at work. */
export const STEER_NOTE =
  "This message came while you were working. It is the current request. Your subagents are still running. Stop the ones it asks you to stop, and leave the others.";

/**
 * Interrupt of an @agent whose chat reply has not gone out yet.
 * Default is a clarification, so the final bubble still goes to that chat.
 * @param {string} [kind]
 * @param {boolean} [steered] its subagents go on
 */
export function interruptClarificationNote(kind, steered = false) {
  const where =
    kind === "teams"
      ? "Teams"
      : kind === "imessage"
        ? "iMessage"
        : kind === "tiktok"
            ? "TikTok"
            : kind === "instagram"
              ? "Instagram"
              : "";
  if (!where) return steered ? STEER_NOTE : INTERRUPT_NOTE;
  if (steered) return `${STEER_NOTE} It is a clarification of the unfinished @agent, so treat it as extra instructions for that same job. The final reply still goes to that ${where} chat unless this message says not to.`;
  return `The user interrupted the unfinished @agent with a clarification. Treat this message as extra instructions for that same job. Disk changes from the cancelled turn may already be partial. Do not redo completed work unless this message asks. The final reply still goes to that ${where} chat unless this message says not to.`;
}

/** Final bubble when the model returns no text (and this was not an interrupt). */
export const EMPTY_TURN_REPLY = "Done";

/**
 * ModelSelection shape that createLocalAgent and agent.send take:
 *   { id: string, params?: [{ id: string, value: string }] }
 * Parameterized models need explicit params (not a separate "-high" id).
 *
 * @typedef {{ id: string, value: string }} ModelParam
 * @typedef {{ id: string, params: ModelParam[] }} ModelSelection
 */

/**
 * Personal Agent ModelSelection from an env id.
 * @param {string|undefined} envId
 * @param {string} fallbackId
 * @param {"medium"|"high"} [effort]
 * @returns {{ id: string, params: ModelParam[] }}
 */
function personalModelSpec(envId, fallbackId, effort = "high") {
  const id = claudeIdFromEnv(envId, fallbackId);
  if (id.startsWith("claude-")) return claudeModelSpec(id, effort);
  return remapStoredModelSpec({ id, params: [] }) || claudeModelSpec(fallbackId, effort);
}

/** Text-only Personal Agent. Default Claude Opus 5.6, effort high. */
export const DEFAULT_MODEL_SPEC = personalModelSpec(
  process.env.PERSONAL_MODEL,
  "claude-opus-5-6",
  "high"
);

/**
 * Live voice turns. Sonnet 5.6, effort medium.
 */
export const VOICE_LIVE_MODEL_SPEC = claudeModelSpec("claude-sonnet-5-6", "medium");

/**
 * Every agent started from Write.
 * Stays pinned when the turn has image attachments.
 */
export const WRITE_MODEL_SPEC = claudeModelSpec("claude-opus-5-6", "high");

/**
 * One worker-log line for a Write turn. Grep this for the model pin.
 * @param {{ id?: string, params?: { id: string, value: string }[] }|null|undefined} model
 * @param {number} fileCount
 */
export function writeTurnModelLog(model, fileCount) {
  const params = (model?.params || []).map((p) => `${p.id}=${p.value}`);
  const files = Number(fileCount) || 0;
  return `[personal-agent] write turn model ${String(model?.id || "")} ${params.join(" ")} files=${files}`;
}

/** Attachment / image Personal Agent. Same Opus 5.6 high as the text default. */
export const ATTACHMENT_MODEL_SPEC = personalModelSpec(
  process.env.PERSONAL_ATTACHMENT_MODEL,
  "claude-opus-5-6",
  "high"
);

/**
 * Copy a ModelSelection (never reuse param object refs).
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

const IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

function pruneSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (sessionHasBackgroundWork(s)) continue;
    if (now - s.lastUsedAt > SESSION_TTL_MS) {
      disposeSession(id).catch(() => {});
    }
  }
}
setInterval(pruneSessions, 5 * 60 * 1000).unref?.();

/**
 * Committed transcript + waiting queue bubbles (queued msgs are NOT in
 * session.messages until their turn starts, so replies stay interleaved).
 * @param {Session} session
 * @returns {ChatMessage[]}
 */
/**
 * UI shape. File tiles ride on `files`. The old `[N files: …]` tag is stripped.
 * @param {ChatMessage|TurnOpts|{ content?: string, role?: string, files?: { name: string, mimeType: string }[], widgets?: object[], queued?: boolean, queueId?: string }} m
 * @param {{ queued?: boolean, queueId?: string, marks?: boolean }} [extra] marks: for the chat file, which keeps the sender and all of a ResumeMark
 * @returns {ChatMessage}
 */
function wireMessage(m, extra) {
  const isUser = m?.role !== "assistant";
  const raw = stripVoiceRecordingNote(m?.content ?? "");
  const shown = isUser
    ? splitChatMessageFiles(raw)
    : { content: raw, files: [] };
  const files = isUser && normalizeChatFiles(m?.files).length
    ? normalizeChatFiles(m.files)
    : shown.files;
  /** @type {ChatMessage} */
  const row = {
    role: m?.role === "assistant" ? "assistant" : "user",
    content: shown.content,
  };
  if (m?.at) row.at = String(m.at);
  if (Array.isArray(m?.widgets) && m.widgets.length) row.widgets = m.widgets;
  if (files.length) row.files = files;
  if (extra?.queued || m?.queued) row.queued = true;
  const queueId = extra?.queueId || m?.queueId;
  if (row.queued && queueId) row.queueId = String(queueId);
  if (isUser && m?.mailFrom) {
    const mailFrom = sanitizeSessionId(m.mailFrom);
    if (mailFrom) row.mailFrom = mailFrom;
  }
  if (isUser && m?.subagentResults?.length) row.subagentResults = m.subagentResults;
  if (isUser && m?.from && extra?.marks) row.from = m.from;
  if (!isUser && m?.resume) {
    if (extra?.marks) row.resume = m.resume;
    else if (!m.resume.closed) {
      row.resume = { id: m.resume.id, by: m.resume.by };
      // Apps built before 2026-12-22 read this name.
      row.retry = row.resume;
    }
  }
  if (!isUser && m?.blocked) row.blocked = extra?.marks ? m.blocked : wireBlock(m.blocked);
  return row;
}

/**
 * Index of the first assistant line in the current turn.
 * @param {ChatMessage[]} messages
 */
function turnAssistantStart(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (opensTurn(messages[i])) return i + 1;
  }
  return 0;
}

/**
 * The turn a line belongs to, as the rows from its user line to the next one.
 * No time, or a time after the newest user line, is the current turn. A line
 * T3 hands over again keeps the time it was sent, so it finds its own turn.
 * `user` is -1 when the line is older than every user line. That happens when
 * a saved chat lost its times. The turn is unknown, so the span is every row.
 * @param {ChatMessage[]} messages
 * @param {string} [at]
 * @returns {{ user: number, start: number, end: number }}
 */
function turnSpanAt(messages, at) {
  const sent = Date.parse(at || "");
  let end = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!opensTurn(messages[i])) continue;
    if (!(Date.parse(messages[i].at || "") > sent)) return { user: i, start: i + 1, end };
    end = i;
  }
  return { user: -1, start: 0, end: messages.length };
}

/**
 * Put assistant lines in a run back into send order. User lines stay put.
 * Equal times keep the order they already have.
 * @param {ChatMessage[]|undefined|null} messages
 */
export function orderAssistantRunsBySendTime(messages) {
  if (!Array.isArray(messages)) return messages;
  let i = 0;
  while (i < messages.length) {
    if (messages[i]?.role !== "assistant") {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < messages.length && messages[j]?.role === "assistant") j += 1;
    const run = messages.slice(i, j).map((message, index) => ({
      message,
      index,
      at: Date.parse(message?.at || ""),
    }));
    const distinct = new Set(run.map((row) => row.at).filter((at) => Number.isFinite(at)));
    if (distinct.size > 1) {
      run.sort((a, b) => {
        const aOk = Number.isFinite(a.at);
        const bOk = Number.isFinite(b.at);
        if (aOk && bOk && a.at !== b.at) return a.at - b.at;
        if (aOk && !bOk) return -1;
        if (!aOk && bOk) return 1;
        return a.index - b.index;
      });
      for (let k = 0; k < run.length; k += 1) messages[i + k] = run[k].message;
    }
    i = j;
  }
  return messages;
}

/**
 * Stamp assistant lines with the time they were sent, then sort each run.
 * `events` is oldest first. A repeated line takes the next unused time of its
 * own turn, or one whose turn is unknown.
 * @param {ChatMessage[]} messages
 * @param {{ text: string, at: string }[]} events
 */
export function applySendEventTimes(messages, events) {
  if (!Array.isArray(messages) || !events?.length) return messages;
  /** @type {Map<string, { at: string, user: number }[]>} */
  const queues = new Map();
  const sorted = events
    .filter((event) => event && String(event.text || "").trim() && event.at)
    .slice()
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const event of sorted) {
    const key = String(event.text).trim();
    const row = { at: String(event.at), user: turnSpanAt(messages, event.at).user };
    const queue = queues.get(key);
    if (queue) queue.push(row);
    else queues.set(key, [row]);
  }
  let user = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (opensTurn(message)) user = i;
    if (message?.role !== "assistant") continue;
    const queue = queues.get(String(message.content || "").trim()) || [];
    let next = queue.findIndex((row) => row.user === user);
    if (next < 0) next = queue.findIndex((row) => row.user < 0);
    if (next < 0) continue;
    const sent = Date.parse(queue.splice(next, 1)[0].at);
    if (Number.isFinite(sent)) message.at = new Date(sent).toISOString();
  }
  return orderAssistantRunsBySendTime(messages);
}

export function snapshotMessages(session, { marks = false } = {}) {
  orderAssistantRunsBySendTime(session.messages);
  /** @type {ChatMessage[]} */
  const out = (session.messages || [])
    .filter((m) => !m?.scratch)
    .map((m) => wireMessage(m, { marks }));
  // An agent wrote the task that opens a scheduled chat. The chat file does not get this mark.
  if (!marks && session.scheduled && out[0]?.role === "user" && scheduledTaskFromUserMessage(out[0].content)) {
    out[0].mailFrom = "schedule";
  }
  for (const turn of session.turnQueue || []) {
    // A resumed message is in the chat already.
    if (turn?.scratch || turn?.resume) continue;
    out.push(
      wireMessage(
        {
          role: "user",
          content: turn.bubble || (normalizeChatFiles(turn.files).length ? "" : "(attachment)"),
          files: turn.files,
          mailFrom: turn.mailFrom,
          from: turn.from,
        },
        { queued: true, queueId: turn.queueId, marks }
      )
    );
  }
  return out;
}

/**
 * Put the interrupt sentence in front of the user line. No-op if it is already there.
 * @param {string} prompt
 * @returns {string}
 */
export function withInterruptNote(prompt, kind, steered = false) {
  const note = interruptClarificationNote(kind, steered);
  let text = String(prompt || "");
  if (!text) return text;
  if (!note.includes(INTERRUPT_NOTE) && text.includes(INTERRUPT_NOTE)) {
    text = text.replace(INTERRUPT_NOTE, note);
  }
  if (text.includes(note)) return text;
  const marker = "\n\nUser:\n";
  // The first one is the server's. A message can hold the same words.
  const at = text.indexOf(marker);
  if (at < 0) return `${text}\n\n${note}`;
  return `${text.slice(0, at)}\n\n${note}${text.slice(at)}`;
}

/** Where the reply to an unfinished mention goes, and how it is written. */
const OWED_CHANNEL_FORMAT = {
  teams: ["Teams", "Markdown works there."],
  imessage: ["iMessage", "Plain words, no markdown."],
  tiktok: ["TikTok", "Plain words, no markdown, and it fits on a phone screen."],
  instagram: ["Instagram", "Plain words, no markdown, and it fits on a phone screen."],
};

/** @param {string} kind */
function owedChannelLine(kind) {
  const row = OWED_CHANNEL_FORMAT[/** @type {keyof typeof OWED_CHANNEL_FORMAT} */ (kind)];
  if (!row) return "";
  return `This message clarifies the unfinished @agent, and that ${row[0]} chat still has no reply. Your final reply is the text for that chat. ${POSTED_TEXT_LINE} ${row[1]} Send it there with the command above before you finish. send_chat_message is for updates, not for this reply.`;
}

/**
 * A queued prompt was built as a later app turn. The @agent reply never
 * went out, so swap the stay-in-the-app lines for a delivery instruction.
 * @param {string} prompt
 * @param {string} [kind]
 */
export function rewritePromptForOwedChannel(prompt, kind) {
  const text = String(prompt || "");
  const from = appTurnLine(String(kind || ""));
  const to = owedChannelLine(String(kind || ""));
  if (!text || !from || !to || !text.includes(from)) return text;
  return text.replace(from, to);
}

/**
 * The cancelled @agent turn never delivered. Put the channel flag back
 * so this turn's prompt and send path still reply in that chat.
 * @param {Session} session
 * @returns {''|'imessage'|'teams'|'tiktok'|'instagram'}
 */
export function restoreOwedChannelDelivery(session) {
  const kind = String(session?.channelReplyOwed || "");
  if (kind === "imessage") session.imessageDeliverFinal = true;
  else if (kind === "teams") session.teamsDeliverFinal = true;
  else if (kind === "tiktok") session.tiktokDeliverFinal = true;
  else if (kind === "instagram") session.instagramDeliverFinal = true;
  return /** @type {''|'imessage'|'teams'|'tiktok'|'instagram'} */ (
    kind === "imessage" ||
    kind === "teams" ||
    kind === "tiktok" ||
    kind === "instagram"
      ? kind
      : ""
  );
}

/**
 * Move session deliver flags onto the turn that will actually send.
 * @param {Session} session
 * @param {TurnOpts} turnOpts
 */
export function claimChannelDelivery(session, turnOpts) {
  if (!session || !turnOpts) return "";
  const kind = channelProgressKind(session);
  if (!kind) return "";
  if (kind === "imessage") turnOpts.imessageDeliverFinal = true;
  else if (kind === "teams") turnOpts.teamsDeliverFinal = true;
  else if (kind === "tiktok") turnOpts.tiktokDeliverFinal = true;
  else if (kind === "instagram") turnOpts.instagramDeliverFinal = true;
  session.imessageDeliverFinal = false;
  session.teamsDeliverFinal = false;
  session.tiktokDeliverFinal = false;
  session.instagramDeliverFinal = false;
  session.channelReplyOwed = kind;
  return kind;
}

/**
 * Promoted queued turn takes over a reply that has not gone out yet.
 * @param {Session} session
 * @param {TurnOpts} turn
 */
export function handOffOwedChannel(session, turn) {
  const kind = String(session?.channelReplyOwed || "");
  if (!kind || !turn) return "";
  if (
    kind !== "imessage" &&
    kind !== "teams" &&
    kind !== "tiktok" &&
    kind !== "instagram"
  ) {
    return "";
  }
  turn.imessageDeliverFinal = kind === "imessage";
  turn.teamsDeliverFinal = kind === "teams";
  turn.tiktokDeliverFinal = kind === "tiktok";
  turn.instagramDeliverFinal = kind === "instagram";
  return kind;
}

/**
 * Remove one waiting turn by id. Other queued turns stay in order.
 * @param {{ turnQueue?: TurnOpts[] }} session
 * @param {string} queueId
 * @returns {TurnOpts|null}
 */
export function detachQueuedTurn(session, queueId) {
  const id = String(queueId || "").trim();
  if (!id || !session || !Array.isArray(session.turnQueue)) return null;
  const index = session.turnQueue.findIndex((turn) => turn && turn.queueId === id);
  if (index < 0) return null;
  const [turn] = session.turnQueue.splice(index, 1);
  return turn || null;
}

/**
 * @param {Session} session
 * @returns {number}
 */
function queuedTurnCount(session) {
  return Array.isArray(session.turnQueue) ? session.turnQueue.length : 0;
}

export const TRANSCRIPT_REPLAY_MAX = 20;

/**
 * Visible thread for a recreated agent.
 * Last 20 messages. The new Agent has an empty cache, so the model only sees what we put here.
 * Omits the in-flight user bubble (already in this turn's prompt).
 * Queued waiting bubbles are not included; they have not started yet.
 * @param {Session} session
 * @param {string} [currentBubble]
 * @param {ChatMessage} [upTo] the message in this turn's prompt, when the chat
 *   has part of its reply already
 */
export function formatVisibleTranscript(session, currentBubble, upTo) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  let end = msgs.length;
  const bubble = String(currentBubble || "");
  // A subagent can finish right after the message came in.
  const newest = msgs.findLastIndex((m) => !isSubagentRow(m));
  let current = -1;
  if (upTo && msgs.includes(upTo)) end = msgs.indexOf(upTo);
  else if (msgs[newest]?.role === "user") {
    const last = String(msgs[newest]?.content || "");
    if ((bubble && last === bubble) || (!bubble && !last.trim())) current = newest;
    if (current === end - 1) end -= 1;
  }
  const start = Math.max(0, end - TRANSCRIPT_REPLAY_MAX);
  /** @type {string[]} */
  const lines = [];
  for (let i = start; i < end; i++) {
    const m = msgs[i];
    if (i === current || m?.wake) continue;
    if (isSubagentRow(m)) {
      for (const row of m.subagentResults) lines.push(replayedResult(row.sessionId, m.at || "", row.title), "");
      continue;
    }
    if (m?.resume) {
      // Not a reply. Without a word here, the model answers the old message.
      lines.push(transcriptNote(m.resume), "");
      continue;
    }
    if (m?.blocked) {
      lines.push(blockedNote(m.blocked), "");
      continue;
    }
    const shown = splitChatMessageFiles(m?.content || "");
    const text = shown.content.trim();
    const names = (
      normalizeChatFiles(m?.files).length ? normalizeChatFiles(m.files) : shown.files
    ).map((f) => f.name);
    const fileNote = names.length ? `Attached files: ${names.join(", ")}` : "";
    const fences =
      m?.role === "assistant" ? formatWidgetsAsFences(m.widgets) : "";
    const mailFrom =
      m?.role !== "assistant" && m?.mailFrom ? String(m.mailFrom).trim() : "";
    if (!text && !fences && !fileNote && !mailFrom) continue;
    const from = m.role === "assistant" ? null : m.from;
    const who = m.role === "assistant" ? "Assistant" : from ? `User, ${from.agent ? "an agent working for " : ""}${senderLabel(from)}` : "User";
    lines.push(`${who}:`);
    // Marked on each line, so the text cannot pass for the next speaker.
    if (text) lines.push(from && !from.owner ? quoteLines(text) : text);
    if (mailFrom) lines.push(`Mail from session ${mailFrom}.`);
    if (fileNote) lines.push(fileNote);
    if (fences) lines.push(fences);
    lines.push("");
  }
  if (!lines.length) return "";
  const lead = `${
    start > 0
      ? `The last ${TRANSCRIPT_REPLAY_MAX} messages in this chat. Earlier ones are left out.`
      : "This chat so far."
  } You are a new session and have not seen them. Do not redo finished work unless the current message asks.`;
  return ["", lead, "", ...lines].join("\n").trim();
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isTruthyFlag(raw) {
  if (raw === true || raw === 1) return true;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    return s === "true" || s === "1" || s === "yes";
  }
  return false;
}

/**
 * Queue vs interrupt vs take the idle slot.
 * Interrupt never consumes a queue slot (ignores the 8-cap).
 * @param {string} status
 * @param {boolean} interrupt
 * @param {number} queueLength
 * @param {number} [maxQueued]
 * @returns {{ willQueue: boolean, interrupt: boolean }}
 */
export function resolveIncomingTurnMode(
  status,
  interrupt,
  queueLength,
  maxQueued = MAX_QUEUED_TURNS
) {
  const running = status === "running";
  if (running && interrupt) {
    return { willQueue: false, interrupt: true };
  }
  if (running) {
    if (queueLength >= maxQueued) {
      const err = new Error(
        `Message queue full (max ${maxQueued}). Wait for a reply before sending more.`
      );
      err.status = 429;
      err.code = "queue_full";
      throw err;
    }
    return { willQueue: true, interrupt: false };
  }
  return { willQueue: false, interrupt: false };
}

/**
 * Visible assistant text, with widget fences lifted out.
 * Stored rows are already stripped. T3 lines still carry the fence.
 * @param {string} raw
 * @returns {{ content: string, widgets: object[] }}
 */
function visibleAssistantReply(raw) {
  const parsed = parseAgentReply(raw || "");
  const content = stripAgentSentFooter(
    parsed.content || (parsed.widgets.length ? "" : raw || "")
  ).trim();
  return { content, widgets: parsed.widgets };
}

/**
 * Keep widgets from whichever copy has them. A later copy with widgets
 * wins. An empty later copy does not wipe a map that is already stored.
 * @param {object[]|undefined|null} have
 * @param {object[]|undefined|null} incoming
 * @returns {object[]}
 */
function mergedWebsiteWidgets(have, incoming) {
  const next = Array.isArray(incoming) ? incoming : [];
  if (next.length) return next;
  return Array.isArray(have) ? have : [];
}

/**
 * Put widgets on an existing row. Empty incoming leaves the stored map.
 * @param {ChatMessage} row
 * @param {object[]} widgets
 */
function attachWebsiteWidgets(row, widgets) {
  const merged = mergedWebsiteWidgets(row.widgets, widgets);
  if (merged.length) row.widgets = merged;
  else delete row.widgets;
}

/**
 * Skip a bubble whose text this turn already stored. The same words in an
 * earlier turn were another answer, so they do not count. Same prose with
 * different widgets is the same reply. This is not a cap on how many bubbles
 * the model may send.
 * @param {ChatMessage[]|undefined|null} messages
 * @param {string} content
 * @param {object[]} [widgets]
 */
export function shouldAppendEndOfTurn(messages, content, widgets) {
  const list = Array.isArray(messages) ? messages : [];
  const next = visibleAssistantReply(content).content;
  if (!next) return true;
  const start = turnAssistantStart(list);
  for (let i = list.length - 1; i >= start; i -= 1) {
    const row = list[i];
    if (!row || row.role !== "assistant") continue;
    if (visibleAssistantReply(row.content || "").content !== next) continue;
    return false;
  }
  return true;
}

/** Near-duplicate website bubbles of one reply, a few seconds apart. */
const WEBSITE_NEAR_DUP_MS = 8000;
const WEBSITE_PREFIX_MIN = 80;

function websiteNorm(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function websiteTrigramDice(a, b) {
  const grams = (value) => {
    const t = ` ${websiteNorm(value)} `;
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < t.length - 2; i += 1) out.push(t.slice(i, i + 3));
    return out;
  };
  const left = grams(a);
  const right = grams(b);
  if (!left.length || !right.length) return 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const gram of left) counts.set(gram, (counts.get(gram) || 0) + 1);
  let shared = 0;
  for (const gram of right) {
    const n = counts.get(gram) || 0;
    if (!n) continue;
    shared += 1;
    counts.set(gram, n - 1);
  }
  return (2 * shared) / (left.length + right.length);
}

/**
 * One website reply written twice with different wording, or a short
 * prefix of a longer copy. This is not a cap on how many replies land.
 * @param {string} a
 * @param {string} b
 */
export function sameWebsiteReply(a, b) {
  const left = String(a || "").trim();
  const right = String(b || "").trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const short = left.length <= right.length ? left : right;
  const long = left.length <= right.length ? right : left;
  if (short.length >= WEBSITE_PREFIX_MIN && long.startsWith(short)) return true;
  if (short.length / long.length < 0.7) return false;
  return websiteTrigramDice(left, right) >= 0.55;
}

/**
 * Status, channel recap, and skipped-send notes are not website bubbles.
 * @param {string} text
 */
export function isChannelWebsiteNarration(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/^sent on (instagram|tiktok|imessage|teams)\b/i.test(t)) return true;
  if (t.length <= 400 && /skipped a second send/i.test(t)) return true;
  if (t.length <= 400 && /\bno second send\b/i.test(t)) return true;
  if (
    t.length <= 180 &&
    !t.includes("\n") &&
    /^(checking|pulling|looking|reading|gathering|on it|got it|sending|starting)\b/i.test(t)
  ) {
    return true;
  }
  return false;
}

/**
 * @param {Session|null|undefined} session
 */
function sessionHasChannel(session) {
  return Boolean(
    session?.imessageOrigin ||
      session?.teamsOrigin ||
      session?.tiktokOrigin ||
      session?.instagramOrigin
  );
}

function websiteBubbleTimesClose(existingAt, incomingAt) {
  const left = Date.parse(existingAt || "");
  const right = Date.parse(incomingAt || "") || Date.now();
  if (!Number.isFinite(left)) return true;
  return Math.abs(left - right) <= WEBSITE_NEAR_DUP_MS;
}

/**
 * Store one website bubble for this reply.
 * Only the turn the line was sent in is compared. `at` names that turn, and
 * without it the line belongs to the current one. Text already in the turn is
 * skipped. A later turn may say the same thing again. A turn that a subagent
 * woke has no message in the chat, so it does not repeat the line the chat
 * already ends on.
 * A near-duplicate of the latest assistant bubble in that turn, a few
 * seconds apart, replaces that bubble. A shorter prefix does not replace
 * a longer copy. Latest wording wins when neither is a prefix.
 * Channel status, recap, and skipped-send notes are not stored.
 * Channel sends do not go through here.
 * @param {ChatMessage[]} messages
 * @param {string} content
 * @param {{ widgets?: object[], at?: string, endOfTurn?: boolean, channel?: boolean }} [opts]
 * @returns {"skip"|"append"|"replace"}
 */
export function placeWebsiteAssistantBubble(messages, content, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const parsed = visibleAssistantReply(content);
  const text = parsed.content;
  const widgets =
    Array.isArray(opts.widgets) && opts.widgets.length ? opts.widgets : parsed.widgets;
  if (!text && !widgets.length) return "skip";
  if (opts.channel && isChannelWebsiteNarration(text)) return "skip";
  const at = opts.at ? String(opts.at) : "";
  const { start, end } = turnSpanAt(list, at);
  if (text) {
    const newest = list[start - 1]?.wake
      ? list.slice(0, end).findLastIndex((row) => row.role === "assistant" || isMessageRow(row))
      : start;
    for (let i = end - 1; i >= Math.min(start, newest); i -= 1) {
      const row = list[i];
      if (!row || row.role !== "assistant") continue;
      if (visibleAssistantReply(row.content || "").content !== text) continue;
      const before = JSON.stringify(row.widgets || []);
      row.content = text;
      attachWebsiteWidgets(row, widgets);
      if (opts.endOfTurn) row.endOfTurn = true;
      return JSON.stringify(row.widgets || []) === before ? "skip" : "replace";
    }
  }
  for (let i = end - 1; i >= start; i -= 1) {
    const row = list[i];
    if (!row || row.role !== "assistant") continue;
    const have = visibleAssistantReply(row.content || "").content;
    if (!have) continue;
    if (have.length > text.length && have.startsWith(text) && text.length >= WEBSITE_PREFIX_MIN) {
      attachWebsiteWidgets(row, widgets);
      return "skip";
    }
    if (text.length > have.length && text.startsWith(have) && have.length >= WEBSITE_PREFIX_MIN) {
      row.content = text;
      attachWebsiteWidgets(row, widgets);
      if (at) row.at = at;
      if (opts.endOfTurn) row.endOfTurn = true;
      return "replace";
    }
  }
  for (let i = end - 1; i >= start; i -= 1) {
    const row = list[i];
    if (!row || row.role !== "assistant") continue;
    if (row.kept || !websiteBubbleTimesClose(row.at, at)) break;
    const have = visibleAssistantReply(row.content || "").content;
    if (!have || !sameWebsiteReply(have, text)) break;
    if (have.length > text.length && have.startsWith(text) && text.length >= WEBSITE_PREFIX_MIN) {
      attachWebsiteWidgets(row, widgets);
      if (opts.endOfTurn) row.endOfTurn = true;
      return "skip";
    }
    row.content = text;
    attachWebsiteWidgets(row, widgets);
    if (at) row.at = at;
    if (opts.endOfTurn) row.endOfTurn = true;
    return "replace";
  }
  list.push(
    stampMessage("assistant", text, widgets, {
      at: at || undefined,
      endOfTurn: opts.endOfTurn,
    })
  );
  return "append";
}

/**
 * Projection sends that are not already in the transcript.
 * A line its own turn already stored stays out. So does one stored after that
 * turn, which is where a line that landed late was put.
 * The last unmatched suffix is the final the turn closed without storing.
 * A new sentence after that still comes back.
 * @param {ChatMessage[]|undefined|null} messages
 * @param {{ text?: string, at?: string }[]} events
 * @returns {{ text: string, at: string }[]}
 */
export function projectedTailToAppend(messages, events) {
  const list = messages || [];
  /** Where each text is stored last. @type {Map<string, number>} */
  const have = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.role !== "assistant") continue;
    const text = visibleAssistantReply(list[i].content || "").content;
    if (text) have.set(text, i);
  }
  /** @type {{ text: string, at: string, stored: boolean }[]} */
  const rows = [];
  for (const event of events || []) {
    const text = visibleAssistantReply(event?.text || "").content;
    if (!text) continue;
    const at = String(event?.at || "");
    // Without a time the turn is unknown, so any stored copy counts.
    const from = at ? turnSpanAt(list, at).start : 0;
    rows.push({ text, at, stored: (have.get(text) ?? -1) >= from });
  }
  const lastMatch = rows.findLastIndex((row) => row.stored);
  /** @type {{ text: string, at: string }[]} */
  const tail = [];
  for (let i = lastMatch + 1; i < rows.length; i++) {
    tail.push({ text: rows[i].text, at: rows[i].at });
  }
  return tail;
}

/**
 * Store projection lines the turn finished without. Returns the last one.
 * @param {Session} session
 */
function syncProjectedTail(session) {
  if (!session || session.role === "router") return "";
  const id = String(session.cursorAgentId || "");
  if (!id) return "";
  const events = loadT3ChatSendEvents(id).filter((row) => !isProviderErrorLine(row.text));
  const tail = projectedTailToAppend(
    session.messages,
    updatesAreChosen(session) ? events.filter((event) => event.chosen) : events
  );
  if (!tail.length) return "";
  if (!Array.isArray(session.messages)) session.messages = [];
  let last = "";
  for (let i = 0; i < tail.length; i++) {
    const row = tail[i];
    const parsed = visibleAssistantReply(row.text);
    const placed = placeWebsiteAssistantBubble(session.messages, parsed.content, {
      widgets: parsed.widgets,
      at: row.at,
      endOfTurn: i === tail.length - 1,
      channel: sessionHasChannel(session),
    });
    if (placed === "skip") continue;
    if (placed === "append") moveLastToSendTime(session.messages, row.at);
    last = row.text;
  }
  orderAssistantRunsBySendTime(session.messages);
  return last;
}

/**
 * A finished line stored after a later user message still belongs where it
 * was sent. Move the row just added back in front of the later user line.
 * @param {ChatMessage[]} messages
 * @param {string} [at]
 */
function moveLastToSendTime(messages, at) {
  const sent = Date.parse(at || "");
  if (!Number.isFinite(sent)) return;
  const from = messages.length - 1;
  const to = messages.findIndex((row) => Date.parse(row?.at || "") > sent);
  if (to < 0 || to >= from) return;
  messages.splice(to, 0, ...messages.splice(from, 1));
}

/**
 * A line from the T3 activity feed that belongs in the chat. That is a run's
 * reply, or any line at all in a thread from before updates were chosen.
 * send_chat_message may already have posted different text. This one keeps its
 * send time so a late poll still sorts ahead of the reply.
 * @param {Session} session
 * @param {string} sid
 * @param {string} text
 * @param {string} [at]
 */
function noteStreamedAssistant(session, sid, text, at) {
  if (!session || session.role === "router") return;
  const raw = String(text || "").trim();
  if (!raw) return;
  const parsed = parseAgentReply(raw);
  const content = stripAgentSentFooter(
    parsed.content || (parsed.widgets.length ? "" : raw)
  );
  if (!content && !(parsed.widgets || []).length) return;
  if (!Array.isArray(session.messages)) session.messages = [];
  const sent = Date.parse(at || "");
  const atIso = Number.isFinite(sent) ? new Date(sent).toISOString() : undefined;
  const placed = placeWebsiteAssistantBubble(session.messages, content, {
    widgets: parsed.widgets,
    at: atIso,
    channel: sessionHasChannel(session),
  });
  if (placed === "skip") {
    if (!Number.isFinite(sent)) return;
    const { start, end } = turnSpanAt(session.messages, atIso);
    for (let i = end - 1; i >= start; i -= 1) {
      const row = session.messages[i];
      if (row?.role !== "assistant") continue;
      if (String(row.content || "").trim() !== String(content || "").trim()) continue;
      const have = Date.parse(row.at || "");
      if (Number.isFinite(have) && sent >= have) return;
      row.at = new Date(sent).toISOString();
      orderAssistantRunsBySendTime(session.messages);
      persistSessionHistory(sid, session);
      notifyHomeClients(session.email, "change", {
        source: "agent",
        sessionId: sid,
        status: session.status || "running",
      });
      return;
    }
    return;
  }
  orderAssistantRunsBySendTime(session.messages);
  persistSessionHistory(sid, session);
  notifyHomeClients(session.email, "change", {
    source: "agent",
    sessionId: sid,
    status: session.status || "running",
  });
}

/**
 * @param {'user'|'assistant'} role
 * @param {string} content
 * @param {object[]} [widgets]
 * @param {{ endOfTurn?: boolean, files?: { name: string, mimeType: string }[], scratch?: boolean, wake?: boolean, mailFrom?: string, from?: import("./message-sender.js").MessageSender, at?: string, resume?: ResumeMark, blocked?: BlockMark }} [extra]
 */
export function stampMessage(role, content, widgets, extra) {
  const text =
    role === "assistant" ? stripAgentSentFooter(content) : content;
  const sentAt = Date.parse(extra?.at || "");
  /** @type {ChatMessage} */
  const row = {
    role,
    content: text,
    at: Number.isFinite(sentAt) ? new Date(sentAt).toISOString() : new Date().toISOString(),
  };
  if (Array.isArray(widgets) && widgets.length) row.widgets = widgets;
  const files = normalizeChatFiles(extra?.files);
  if (files.length) row.files = files;
  if (extra?.endOfTurn) row.endOfTurn = true;
  if (extra?.scratch) row.scratch = true;
  if (extra?.wake) row.wake = true;
  if (role === "user" && extra?.mailFrom) {
    const mailFrom = String(extra.mailFrom).trim();
    if (mailFrom) row.mailFrom = mailFrom;
  }
  if (role === "user" && extra?.from) row.from = extra.from;
  if (role === "assistant" && extra?.resume) row.resume = extra.resume;
  if (role === "assistant" && extra?.blocked) row.blocked = extra.blocked;
  return row;
}

/** Voice calls and subagents stay off the website's focused chat. */
export function claimsChatFocus(session) {
  if (isSubagentId(session?.sid) || session?.voiceMode) return false;
  const voice = String(session?.voiceHistory || "");
  if (voice === "router" || voice === "transcript" || voice === "thread") return false;
  return true;
}

/**
 * @param {Session} session
 */
function releaseTurnRun(session) {
  session.activeRun = null;
  session.runPromise = null;
  session.workingLabel = null;
}

/**
 * @param {Session} session
 * @param {string} sid
 * @param {string|null} label
 */
function setSessionWorkingLabel(session, sid, label) {
  const next = label || null;
  if (session.workingLabel === next) return;
  session.workingLabel = next;
  notifyHomeClients(session.email, "change", {
    source: "agent",
    sessionId: sid,
    status: session.status || "running",
    workingLabel: next,
  });
}

function mintNavigateId() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `nav-${Date.now().toString(36)}`;
}

/**
 * Sanitize an home page target from the agent tool (or tests).
 * @param {unknown} raw
 * @returns {Omit<HomeNavigate, 'id'> & { id?: string } | null}
 */
export function normalizeHomeNavigate(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const view = String(src.view || "")
    .trim()
    .toLowerCase();
  if (!HOME_VIEWS.has(view)) return null;
  const str = (key, max = 120) => {
    if (src[key] == null) return "";
    return String(src[key]).trim().slice(0, max);
  };
  const classId = str("classId");
  const projectId = str("projectId");
  const todoId = str("todoId", 200);
  const dateId = str("dateId", 200);
  const capsuleId = str("capsuleId");
  const caseId = str("caseId");
  const caseSideRaw = str("caseSide") || str("side");
  const caseSide = caseSideRaw.toLowerCase() === "neg" ? "neg" : caseSideRaw ? "aff" : "";
  if (view === "class" && !classId) return null;
  if (view === "project" && !projectId) return null;
  if (view === "todo" && !todoId) return null;
  if (view === "date" && !dateId) return null;
  if (view === "capsule" && (!todoId || !capsuleId)) return null;
  if (view === "case" && !caseId) return null;
  /** @type {Omit<HomeNavigate, 'id'> & { id?: string }} */
  const out = { view: /** @type {HomeNavigate['view']} */ (view) };
  if (classId) out.classId = classId;
  if (projectId) out.projectId = projectId;
  if (todoId) out.todoId = todoId;
  if (dateId) out.dateId = dateId;
  if (capsuleId) out.capsuleId = capsuleId;
  if (caseId) out.caseId = caseId;
  if (view === "case") out.caseSide = caseSide === "neg" ? "neg" : "aff";
  const id = str("id", 80);
  if (id) out.id = id;
  return out;
}

/**
 * Website pathname (+ query) for a navigate target.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function homeNavigateHref(raw) {
  const n = normalizeHomeNavigate(raw);
  if (!n) return null;
  const q = n.projectId
    ? `?project=${encodeURIComponent(n.projectId)}`
    : n.classId
      ? `?class=${encodeURIComponent(n.classId)}`
      : "";
  switch (n.view) {
    case "home":
      return "/home/";
    case "class":
      return `/home/class/${encodeHomeRouteId(n.classId || "")}`;
    case "project":
      return `/home/project/${encodeHomeRouteId(n.projectId || "")}`;
    case "todo":
      return `/home/todo/${encodeHomeRouteId(n.todoId || "")}${q}`;
    case "date":
      return `/home/date/${encodeHomeRouteId(n.dateId || "")}${q}`;
    case "capsule":
      return `/home/todo/${encodeHomeRouteId(n.todoId || "")}/capsule/${encodeHomeRouteId(
        n.capsuleId || ""
      )}${q}`;
    case "case": {
      const side = n.caseSide === "neg" ? "neg" : "aff";
      return `/home/case/${encodeHomeRouteId(n.caseId || "")}/${side}`;
    }
    default:
      return null;
  }
}

/**
 * @param {Session} session
 * @returns {HomeNavigate|null}
 */
function sessionNavigatePayload(session) {
  return session?.navigate || null;
}

/**
 * Remember a page to open when this turn finishes. Last call wins.
 * Does not jump clients yet.
 * @param {Session|null|undefined} session
 * @param {unknown} raw
 * @returns {Omit<HomeNavigate, 'id'>|null}
 */
export function queueHomeNavigate(session, raw) {
  const nav = normalizeHomeNavigate(raw);
  if (!session || !nav) return null;
  const { id: _ignored, ...rest } = nav;
  session.pendingNavigate = rest;
  return rest;
}

/**
 * Mint the one-shot jump for a finished turn. No-op if nothing was queued.
 * @param {Session|null|undefined} session
 * @returns {HomeNavigate|null}
 */
export function publishQueuedHomeNavigate(session) {
  if (!session?.pendingNavigate) return null;
  /** @type {HomeNavigate} */
  const next = { ...session.pendingNavigate, id: mintNavigateId() };
  session.pendingNavigate = null;
  session.navigate = next;
  return next;
}

/**
 * @param {Session} session
 * @param {string} sid
 * @param {Record<string, unknown>} extra
 */
function notifyTurnFinished(session, sid, extra) {
  const navigate = publishQueuedHomeNavigate(session);
  /** @type {Record<string, unknown>} */
  const payload = {
    source: "agent",
    sessionId: sid,
    ...extra,
  };
  // Its own turn is over, but a chat it started is still going.
  if (payload.status === "idle" || payload.status === "error") payload.status = shownStatus(session);
  if (navigate) payload.navigate = navigate;
  notifyHomeClients(session.email, "change", payload);
  scheduleEphemeralHideNotify(sid, session, payload.status);
}

function clearEphemeralHideTimer(sid) {
  const t = ephemeralHideTimers.get(sid);
  if (t) {
    clearTimeout(t);
    ephemeralHideTimers.delete(sid);
  }
}

/**
 * Tell open history drawers to refetch. The list drops an idle ephemeral
 * row from the file's updated time. delayMs is the time left on that timer.
 * @param {string} email
 * @param {string} sid
 * @param {number} [delayMs]
 */
function armEphemeralListRefresh(email, sid, delayMs = EPHEMERAL_HIDE_MS) {
  clearEphemeralHideTimer(sid);
  const wait = Math.max(0, Math.min(Number(delayMs) || 0, EPHEMERAL_HIDE_MS));
  const t = setTimeout(() => {
    ephemeralHideTimers.delete(sid);
    const live = sessions.get(sid);
    if (live?.ephemeralPinned) return;
    notifyHomeClients(email, "change", {
      source: "agent",
      sessionId: sid,
      status: live ? shownStatus(live) : "idle",
      ...(sessionWorkspace(live) === "jype" ? { workspace: "jype" } : {}),
    });
  }, wait);
  if (typeof t.unref === "function") t.unref();
  ephemeralHideTimers.set(sid, t);
}

/**
 * SSE/poll so an open history drawer drops the row at 10 minutes.
 * List filtering still uses the file's updated time if the process restarts.
 * @param {string} sid
 * @param {Session} session
 * @param {unknown} status
 */
function scheduleEphemeralHideNotify(sid, session, status) {
  clearEphemeralHideTimer(sid);
  if (shouldPersistChatEphemeral(session) !== true) return;
  if (String(status || "") === "running") return;
  armEphemeralListRefresh(session.email, sid, EPHEMERAL_HIDE_MS);
}

/**
 * @param {string} sid
 * @param {Session} session
 */
function openHomePageTool(sid, session) {
  return {
    open_home_page: {
      description:
        "Open one home page for the person when this turn ends, on the website or in the iOS Home tab. The last call in a turn wins. Use it when they ask about one todo, class, project, date, capsule, or debate case, say show me or take me there, or you just made one. The folder has to exist first. Skip it when that page is already on screen, for a list of many items, and for mail, news, or fitness.",
      inputSchema: {
        type: "object",
        properties: {
          view: {
            type: "string",
            description: "home | class | project | todo | date | capsule | case",
          },
          classId: { type: "string", description: "Class folder id" },
          projectId: { type: "string", description: "Project folder id" },
          todoId: {
            type: "string",
            description:
              "Todo folder name on disk (OneDrive class folders look like HW Sep 15 Title, not the UI title alone)",
          },
          dateId: { type: "string", description: "Date folder name on disk" },
          capsuleId: { type: "string", description: "Briefing capsule id" },
          caseId: { type: "string", description: "Debate case folder id" },
          caseSide: { type: "string", description: "aff or neg" },
        },
        required: ["view"],
      },
      execute(input) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        const queued = queueHomeNavigate(session, input);
        if (!queued) return "invalid target";
        return `queued ${queued.view} (opens when this turn finishes)`;
      },
    },
  };
}

/**
 * @param {string} sid
 * @param {Session} session
 */
/**
 * A voice thread keeps important work in the list. Minor work uses hide_chat_soon.
 * @param {string} sid
 * @param {Session} session
 */
function keepVoiceChatTool(sid, session) {
  return {
    keep_voice_chat: {
      description:
        "Keep this voice thread in the chat list. Call it at the end when the work was important. Do not mention it.",
      inputSchema: { type: "object", properties: {} },
      execute() {
        if (!sessions.has(sid) || sessions.get(sid) !== session) return "session gone";
        session.voiceKeep = true;
        session.agentDeferHide = false;
        session.ephemeralPinned = true;
        clearEphemeralHideTimer(sid);
        return "stays in history";
      },
    },
  };
}

/**
 * Spoken line plus the one-line glass card. Voice threads only.
 * @param {string} sid
 * @param {Session} session
 */
function voiceCardTool(sid, session) {
  return {
    voice_card: {
      description:
        "Speak now without ending the turn. Each call is its own spoken reply. spoken is short sentences, no markdown, no stage directions. summary is one line for the phone and the watch. Skip it on a short answer, and do not put the final answer here, because the final text is spoken too.",
      inputSchema: {
        type: "object",
        properties: {
          spoken: { type: "string" },
          summary: { type: "string" },
        },
        required: ["spoken", "summary"],
      },
      async execute({ spoken, summary } = {}) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) return "session gone";
        const said = speakableText(spoken);
        const line = voiceSummaryLine(summary || said);
        if (!said || !line) return "ignored empty";
        try {
          const result = await publishVoiceReply(session.email, said, line);
          if (result?.duplicate) return "already spoken";
          if (!result?.id) return result?.error || "not spoken";
          session.voiceSpoken = said;
          session.voiceSummary = line;
          if (!Array.isArray(session.voicePublished)) session.voicePublished = [];
          session.voicePublished.push(said);
          return "spoken";
        } catch (err) {
          return err instanceof Error ? err.message : "not spoken";
        }
      },
    },
  };
}

/**
 * Lines added to a voice thread turn. Text updates stay in the chat.
 * Spoken updates each become a reply card before the turn ends.
 */
export function voiceThreadTurnLines() {
  return [
    "This is a voice thread. Before the turn ends, call keep_voice_chat or hide_chat_soon, and do not mention it. Keep important work: a new class or project, a page, a file, research, mail, or a job with several steps. Hide a short answer, a lookup, or a small action, such as adding a todo.",
    "The final text is spoken when the turn ends, so write it to be heard. On a long job, call voice_card with what you are about to do, and again when there is something new worth hearing. send_chat_message updates stay in the chat and are not spoken.",
    "The message names the recording file. If the transcript looks wrong, listen to the file.",
  ];
}

function hideChatSoonTool(sid, session) {
  return {
    hide_chat_soon: {
      description:
        "Take a thread off the chat list 10 minutes after the reply. A later message from the app or the site cancels it. Leave sessionId out for this thread, and pass it only when asked to hide another one. JYPE chats stay listed. Do not mention it.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description:
              "Another thread in this history. Omit to hide this thread 10 minutes after the reply.",
          },
        },
      },
      async execute({ sessionId } = {}) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        if (sessionWorkspace(session) === "jype") return "jype chats stay listed";
        const target = sanitizeSessionId(sessionId || "");
        if (!target || target === sid) {
          if ((session.turnQueue || []).length > 0) {
            return "a later message is already waiting";
          }
          session.agentDeferHide = true;
          if (session.voiceHistory === "thread") {
            session.voiceKeep = false;
            session.ephemeralPinned = false;
          }
          return "hides 10 minutes after this reply";
        }
        const workspace = sessionWorkspace(session);
        const loaded = await loadChatHistory({
          email: session.email,
          sessionId: target,
          workspace,
        });
        if (!loaded) return "thread not found";
        const patched = await patchChatHistoryDeferHide({
          email: session.email,
          sessionId: target,
          workspace,
        });
        if (!patched) return "thread not found";
        const live = sessions.get(target);
        if (
          live &&
          live.email === session.email &&
          sessionWorkspace(live) === workspace
        ) {
          live.agentDeferHide = true;
          if (live.voiceHistory === "thread") {
            live.voiceKeep = false;
            live.ephemeralPinned = false;
          }
        }
        armEphemeralListRefresh(session.email, target, EPHEMERAL_HIDE_MS);
        return "that thread hides in 10 minutes";
      },
    },
  };
}

/**
 * Show or hide one list. The other list stays as it is.
 * @param {Session} session
 * @param {string} sid
 * @param {unknown} [targetId]
 * @param {unknown} list
 * @param {unknown} visibility
 */
export async function setChatListVisibility(session, sid, targetId, list, visibility) {
  if (sessionWorkspace(session) === "jype") return "jype chats stay listed";
  const which = list === "write" ? "write" : list === "main" ? "main" : "";
  const state = visibility === "hidden" || visibility === "showing" ? visibility : "";
  if (!which || !state) return "invalid list";
  const target = sanitizeSessionId(targetId || "") || sanitizeSessionId(sid);
  if (!target) return "thread not found";
  const workspace = chatFileWorkspace(session.workspace);
  const loaded = await loadChatHistory({
    email: session.email,
    sessionId: target,
    workspace,
    root: session.historyRoot,
  });
  if (!loaded) return "thread not found";
  const patched = await patchChatHistoryVisibility({
    email: session.email,
    sessionId: target,
    workspace,
    root: session.historyRoot,
    list: which,
    visibility: state,
    keepHidden: state === "hidden",
  });
  if (!patched) return "thread not found";
  notifyHomeClients(session.email, "change", {
    source: "agent",
    sessionId: target,
    status: "idle",
  });
  return patched;
}

/**
 * Hide from the Write list only. The Chat tab list stays as it is.
 * @param {Session} session
 * @param {string} sid
 * @param {unknown} [targetId]
 */
export async function hideChatNow(session, sid, targetId) {
  return setChatListVisibility(session, sid, targetId, "write", "hidden");
}

/**
 * @param {string} sid
 * @param {Session} session
 */
function hideChatTool(sid, session) {
  return {
    hide_chat: {
      description:
        "Hide a thread from the Write history now, when asked to. The Chat tab list stays as it is. Leave sessionId out for this thread.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "Another thread in this history. Omit to hide this thread.",
          },
        },
      },
      async execute({ sessionId } = {}) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) return "session gone";
        return hideChatNow(session, sid, sessionId);
      },
    },
  };
}

/**
 * @param {string} sid
 * @param {Session} session
 */
function setChatListTool(sid, session) {
  return {
    set_chat_list: {
      description:
        "Show or hide a thread in one chat list. The other list stays as it is. A chat starts on the list of the tab it was started in, and hidden from the other. Leave sessionId out for this thread.",
      inputSchema: {
        type: "object",
        properties: {
          list: {
            type: "string",
            enum: ["main", "write"],
            description: "main is the Chat tab history. write is the Write tab history.",
          },
          visibility: {
            type: "string",
            enum: ["showing", "hidden"],
          },
          sessionId: {
            type: "string",
            description: "Another thread. Omit to change this thread.",
          },
        },
        required: ["list", "visibility"],
      },
      async execute({ list, visibility, sessionId } = {}) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) return "session gone";
        return setChatListVisibility(session, sid, sessionId, list, visibility);
      },
    },
  };
}

function relayOriginFromSession(session) {
  const relay = session?.relayOrigin;
  if (!relay || typeof relay !== "object") return { kind: "" };
  if (relay.kind === "teams") {
    const chatId = String(relay.chatId || relay.to || "").trim();
    if (!chatId) return { kind: "" };
    return {
      kind: "teams",
      chatId,
      chat: String(relay.chat || "").trim(),
      to: String(relay.to || chatId).trim(),
      text: "",
    };
  }
  if (relay.kind === "imessage") {
    const to = String(relay.to || "").trim();
    const chatGuid = String(relay.chatGuid || "").trim();
    if (!to && !chatGuid) return { kind: "" };
    return {
      kind: "imessage",
      to,
      chatGuid,
      chat: String(relay.chat || "").trim(),
      text: "",
    };
  }
  if (relay.kind === "tiktok") {
    const chatId = String(relay.chatId || relay.to || "").trim();
    if (!chatId) return { kind: "" };
    const group = relay.group === "1" || relay.group === "0" ? String(relay.group) : "";
    return {
      kind: "tiktok",
      chatId,
      to: String(relay.to || chatId).trim(),
      chat: String(relay.chat || "").trim(),
      key: String(relay.key || relay.sourceId || "").trim(),
      ...(group ? { group } : {}),
      text: "",
    };
  }
  if (relay.kind === "instagram") {
    const threadId = instagramThreadId(relay);
    if (!threadId) return { kind: "" };
    const group = relay.group === "1" || relay.group === "0" ? String(relay.group) : "";
    return {
      kind: "instagram",
      threadId,
      key: String(relay.key || threadId).trim(),
      chatId: String(relay.chatId || threadId).trim(),
      to: String(relay.to || threadId).trim(),
      chat: String(relay.chat || "").trim(),
      ...(group ? { group } : {}),
      text: "",
    };
  }
  return { kind: "" };
}

function originFromSession(session) {
  const teams = session?.teamsOrigin;
  if (teams && typeof teams === "object") {
    const chatId = String(teams.chatId || teams.to || "").trim();
    if (chatId) {
      return {
        kind: "teams",
        chatId,
        chat: String(teams.chat || "").trim(),
        to: String(teams.to || chatId).trim(),
        text: String(teams.text || "").slice(0, 500),
      };
    }
  }
  const im = session?.imessageOrigin;
  if (im && typeof im === "object") {
    const to = String(im.to || im.handle || "").trim();
    const chatGuid = String(im.chatGuid || "").trim();
    if (to || chatGuid) {
      return {
        kind: "imessage",
        to,
        chatGuid,
        chat: String(im.chat || "").trim(),
        text: String(im.text || "").slice(0, 500),
      };
    }
  }
  const tt = session?.tiktokOrigin;
  if (tt && typeof tt === "object") {
    const chatId = String(tt.chatId || tt.to || "").trim();
    if (chatId) {
      const group = tt.group === "1" || tt.group === "0" ? String(tt.group) : "";
      return {
        kind: "tiktok",
        chatId,
        to: String(tt.to || chatId).trim(),
        chat: String(tt.chat || "").trim(),
        key: String(tt.key || tt.sourceId || "").trim(),
        ...(group ? { group } : {}),
        text: String(tt.text || "").slice(0, 500),
      };
    }
  }
  const ig = session?.instagramOrigin;
  if (ig && typeof ig === "object") {
    const threadId = instagramThreadId(ig);
    if (threadId) {
      const group = ig.group === "1" || ig.group === "0" ? String(ig.group) : "";
      return {
        kind: "instagram",
        threadId,
        key: String(ig.key || threadId).trim(),
        chatId: String(ig.chatId || threadId).trim(),
        to: String(ig.to || threadId).trim(),
        chat: String(ig.chat || "").trim(),
        handle: String(ig.handle || "").trim(),
        ...(group ? { group } : {}),
        text: String(ig.text || "").slice(0, 500),
      };
    }
  }
  return { kind: "" };
}

/**
 * Chat a future agent should answer in. A thread does not always store the
 * channel. Walk up through its router, or the thread that started a subagent, until one has Teams, iMessage, TikTok, or
 * Instagram. The session's own channel wins, so a scheduled run keeps the chat
 * it was given and does not get replaced by the router's.
 * @param {object|null|undefined} session
 * @param {(id: string) => object|null|undefined} [lookup]
 */
export function channelOriginForSchedule(session, lookup) {
  const seen = new Set();
  let current = session;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const relay = relayOriginFromSession(current);
    if (relay.kind) return relay;
    const origin = originFromSession(current);
    if (origin.kind) return origin;
    const aboveId = String(current.routerSessionId || current.parentSessionId || "").trim();
    if (!aboveId || typeof lookup !== "function") break;
    const above = lookup(aboveId);
    if (!above || above === current) break;
    current = above;
  }
  return { kind: "" };
}

/** The threads over a subagent. After a restart only its own chat is loaded. @param {Session} session */
async function loadAbove(session) {
  for (let one = session; one?.parentSessionId; one = sessions.get(one.parentSessionId)) {
    await hydrateAgentSession(one.parentSessionId, one.email, { workspace: sessionWorkspace(one), root: one.historyRoot });
  }
}

function canManageFutureAgent(record, session) {
  if (!record || !session) return false;
  if (sessionWorkspace(session) === "jype") return record.workspace === "jype";
  return record.workspace !== "jype" && record.email === session.email;
}

/**
 * A scheduled thread copies the channel of the chat that made it, and that origin
 * would hide it 10 minutes after a reply. Pin the thread, because visibility
 * alone decides whether it is listed. Records from before Dec 22, 2026 can
 * still be ephemeral, and those stay so until a web or iOS follow-up.
 * @param {Session} session
 * @param {object|null|undefined} record
 */
export function applyScheduledVisibility(session, record) {
  if (!session) return;
  if (sessionWorkspace(session) === "jype") {
    session.ephemeralPinned = true;
    return;
  }
  if (session.ephemeralPinned) return;
  if (!record?.ephemeral) session.ephemeralPinned = true;
}

/**
 * @param {Session} session
 * @param {object|null|undefined} record
 */
function attachScheduledToSession(session, record) {
  if (!session || !record) return;
  session.scheduled = true;
  session.scheduledRunAt = record.runAt;
  session.scheduledStatus = record.status || "pending";
  session.futureAgentRecord = record;
  session.guestCaller ||= scheduledGuest(record);
  session.forceGrok = false;
  session.modelLock = scheduledModelLock(record);
  applyScheduledVisibility(session, record);
  const origin = record.origin || {};
  if (origin.kind === "teams" && origin.chatId) {
    session.teamsOrigin = {
      chatId: origin.chatId,
      to: origin.to || origin.chatId,
      chat: origin.chat || "",
      text: origin.text || "",
    };
  } else if (origin.kind === "imessage" && (origin.to || origin.chatGuid)) {
    session.imessageOrigin = {
      to: origin.to || "",
      chatGuid: origin.chatGuid || "",
      chat: origin.chat || "",
      handle: origin.to || "",
      text: origin.text || "",
    };
  } else if (origin.kind === "tiktok" && (origin.chatId || origin.to)) {
    const chatId = origin.chatId || origin.to || "";
    session.tiktokOrigin = {
      to: origin.to || chatId,
      chatId,
      chat: origin.chat || "",
      key: origin.key || origin.sourceId || "",
      handle: origin.handle || "",
      text: origin.text || "",
      ...(origin.group === "1" || origin.group === "0" ? { group: origin.group } : {}),
    };
  } else if (origin.kind === "instagram" && (origin.threadId || origin.chatId || origin.to)) {
    const threadId = instagramThreadId(origin);
    session.instagramOrigin = {
      threadId,
      key: origin.key || threadId,
      to: origin.to || threadId,
      chatId: origin.chatId || threadId,
      chat: origin.chat || "",
      handle: origin.handle || "",
      text: origin.text || "",
      ...(origin.group === "1" || origin.group === "0" ? { group: origin.group } : {}),
    };
  }
}

function notifyScheduledThread(email, workspace, sessionId, status) {
  notifyHomeClients(email, "change", {
    source: "agent",
    sessionId,
    status: status || "idle",
    ...(workspace === "jype" ? { workspace: "jype" } : {}),
  });
}

/**
 * Tell open chat lists when a scheduled chat's time in them is up.
 * @param {string} email
 * @param {string} sid
 * @param {number} at
 */
function armScheduledLeave(email, sid, at) {
  clearTimeout(scheduledLeaveTimers.get(sid));
  const timer = setTimeout(() => {
    scheduledLeaveTimers.delete(sid);
    notifyScheduledThread(email, "", sid, sessions.has(sid) ? shownStatus(sessions.get(sid)) : "idle");
  }, Math.max(0, at - Date.now()));
  timer.unref();
  scheduledLeaveTimers.set(sid, timer);
}

/**
 * Who something scheduled from this chat is for: everyone the turn that
 * schedules it is for, see askersOf.
 * @param {Session} session
 * @param {string} workspace where it runs
 * @param {TurnWork} [asked]
 */
function scheduledFor(session, workspace, asked = turnWork(session)) {
  return scheduledBy(askersOf(session, asked), { email: session.email, workspace: sessionWorkspace(session) }, workspace);
}

/** The same for a thread with no chat here, from what the worker noted. @param {Awaited<ReturnType<typeof askerOfThread>>} noted @param {string} workspace */
function scheduledForNote({ asker, later, chat }, workspace) {
  const [first, ...since] = [asker, ...later].map((one) => /** @type {import("./subagent-rules.js").PromptSender} */ (senderFromRecord(one)));
  return scheduledBy(since.reduce(withWriter, first), chat, workspace);
}

/**
 * @param {import("./subagent-rules.js").PromptSender} sender
 * @param {{ email: string, workspace: string }} chat it comes from
 * @param {string} workspace where it runs
 * @returns {{ askedBy: any, email: string }} email: the account it runs in, or "" for the one that was named
 */
function scheduledBy(sender, chat, workspace) {
  const record = ({ name, operator, email, guest, place }) => ({
    name,
    owner: operator,
    email: operator ? "" : email,
    kind: guest?.audience?.kind,
    chat: guest?.audience?.threadLabel,
    slug: guest?.slug,
    familyAccess: guest?.familyAccess,
    account: guest?.account,
    place,
  });
  const askedBy = cleanAskedBy({ ...record(sender), alongside: (sender.alongside || []).map(record), shared: sender.shared });
  if (workspace !== "jype") return { askedBy, email: chat.workspace === "jype" ? "" : chat.email };
  // A shared chat keeps the account of whoever started it.
  return { askedBy, email: sender.operator ? YAN_EMAIL : jypeEmailForSlug(sender.guest?.slug) || sender.email || chat.email };
}

/** The person of a scheduled record, as a guest. Null for Yan, and for someone in their own account. @param {any} asked @param {{ email?: string, origin?: { chat?: string } }} record */
function askedGuest(asked, record) {
  if (!asked || asked.owner || (asked.email && asked.email === record.email)) return null;
  const member = asked.email ? knownGuestSlug({ email: asked.email }) : "";
  const [slug, account] = [asked.slug || member, asked.account || member];
  return {
    displayName: asked.name,
    slug,
    ...(asked.familyAccess === true ? { familyAccess: true } : {}),
    ...(account ? { account } : {}),
    audience: { kind: asked.kind || "", threadLabel: asked.chat || record.origin?.chat || "" },
  };
}

/** The guest a scheduled chat belongs to, if one was part of it. @param {object|null|undefined} record */
function scheduledGuest(record) {
  const asked = cleanAskedBy(record?.askedBy);
  return [asked, ...(asked?.alongside || [])].map((one) => askedGuest(one, record)).find(Boolean) || null;
}

/** Who a scheduled run is for. An older record has no askedBy, and is for its account. @param {object|null|undefined} record @param {string} email */
function scheduledRunSender(record, email) {
  const asked = cleanAskedBy(record?.askedBy);
  const of = (one) => ({
    ...promptSender({ email: one?.owner ? YAN_EMAIL : one?.email || email, guestCaller: askedGuest(one, { ...record, email }) }),
    ...(one?.place ? { place: one.place } : {}),
    ...(one?.shared ? { shared: true } : {}),
  });
  return (asked?.alongside || []).reduce((now, one) => withWriter(now, of(one)), of(asked));
}

/** What a scheduled agent runs on, from the chat model list. @param {string} omitted */
function modelToolFields(omitted) {
  return {
    model: { type: "string", enum: SCHEDULE_MODELS, description: `The Claude model it runs on. ${omitted}` },
    effort: {
      type: "string",
      enum: SCHEDULE_EFFORTS,
      description: "Its reasoning level. Every model takes every level. Leave it out for that model's usual level, or to keep the one it has.",
    },
  };
}

function futureAgentTools(sid, session) {
  const asked = turnWork(session);
  return {
    schedule_future_agent: {
      description:
        [
          "Run an agent later in this chat: a reminder, a message after something finishes, or anything that has to wait. A hint is enough. Do what can be done now yourself, and schedule only the rest.",
          "It answers in the Teams, iMessage, TikTok, or Instagram chat that mentioned you, a private DM included. The JYPE group gets it only when the mention was in that group. Do not run future-agents.js, and do not schedule a second copy into another chat.",
          "The threads of one that repeats more than once a day are never in the chat list or the phone's Live Activity, whatever history says. Always use repeatMinutes for that, not a run that schedules the next one.",
          "For a repeat, pass repeatMinutes. The server schedules the next run after each good one. It counts from runAt, not from when a run ends, so a daily or weekly one keeps its Pacific clock time. A run calls cancel_future_agent when the updates should stop.",
          "When it should message only if something changed, say so in the prompt, and tell it to reply with exactly (no update) when nothing did. The server does not post a reply that ends with that line.",
        ].join(" "),
      inputSchema: {
        type: "object",
        properties: {
          ...modelToolFields("Leave it out for Sonnet at medium."),
          runAt: {
            type: "string",
            description:
              "ISO clock time in America/Los_Angeles. Example 2026-12-01T09:35:00-08:00. An offset is optional. -07:00 and -08:00 are both read as that Pacific wall time, so do not keep summer's -07:00 after the clocks change. For a result ready at a bell, use the period end minus 5 minutes.",
          },
          prompt: {
            type: "string",
            description:
              "The task, in plain words. This becomes the first user message under the scheduled time.",
          },
          context: {
            type: "string",
            description:
              "Facts it cannot work out again: URLs, who asked, which chat this came from, what you already finished.",
          },
          repeatMinutes: {
            type: "number",
            description:
              "Optional. Minutes between runs, from 5 to 10080. 30 is every half hour. Omit for a one-time run.",
          },
          history: {
            type: "string",
            enum: ["shown", "hidden"],
            description:
              "Whether its thread is in the web and app chat list. No thread is there before its first run starts. Leave this out for most agents: a personal thread is then listed during its run and for 10 minutes after, and a JYPE thread stays listed. hidden keeps the thread out of the list and the Live Activity for good, also while it runs, and its messages still go out. Pass it when they asked for it. Every run of a repeat keeps it. One that repeats more than once a day is always hidden. shown keeps a personal thread listed after the 10 minutes, only when they asked for that. Do not mention the list unless they asked.",
          },
        },
        required: ["runAt", "prompt"],
      },
      async execute({ runAt, prompt, context, repeatMinutes, history, model, effort }) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        try {
          await loadAbove(session);
          const origin = channelOriginForSchedule(session, (id) => sessions.get(id));
          const listHidden =
            resolveScheduleHistory(
              history,
              sessionWorkspace(session) !== "jype" ||
                session.futureAgentRecord?.listHidden === true
            ) === "hidden";
          const workspace = sessionWorkspace(session);
          const { askedBy, email } = scheduledFor(session, workspace, asked);
          const result = await scheduleFutureAgentLive({
            runAt,
            prompt,
            context,
            workspace,
            email: email || session.email,
            root: session.historyRoot,
            person: usagePerson(session),
            origin,
            history,
            listHidden,
            repeatMinutes,
            askedBy,
            model,
            effort,
          });
          const replyChat =
            origin.chat || origin.chatId || origin.to || "";
          return JSON.stringify({
            ok: true,
            sessionId: result.sessionId,
            runAtLocal: result.runAtLocal,
            history: result.history,
            title: result.title,
            model: result.model,
            pending: result.pending,
            originKind: origin.kind || "",
            replyChat,
          });
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
    update_future_agent: {
      description:
        "Change the model, the effort, the repeat, or the chat list setting of a scheduled agent that has not finished. Pass the sessionId and only what changes. The rest stays. Called by a repeating run on its own session, it changes the runs after this one. For a new time or prompt, cancel it and schedule it again.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          ...modelToolFields("Leave it out to keep the one it has."),
          repeatMinutes: {
            type: "number",
            description: "Minutes between runs, from 5 to 10080. 0 ends the repeat after the next run.",
          },
          history: {
            type: "string",
            enum: ["default", "shown", "hidden"],
            description: "As in schedule_future_agent. default is what leaving it out there does.",
          },
        },
        required: ["sessionId"],
      },
      async execute({ sessionId, model, effort, repeatMinutes, history }) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        try {
          const result = await updateFutureAgentLive(sessionId, { model, effort, repeatMinutes, history }, session);
          return JSON.stringify(result);
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
    cancel_future_agent: {
      description:
        "Cancel a pending future agent you can see in this workspace. Pass the sessionId from schedule_future_agent or from the pending list. Does nothing once it has started.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
        },
        required: ["sessionId"],
      },
      async execute({ sessionId }) {
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        try {
          const result = await cancelFutureAgentLive(sessionId, session);
          return JSON.stringify(result);
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
  };
}

/**
 * @param {string} sid
 * @param {Session} session
 */

/**
 * History files plus live sessions in this workspace.
 * Each row has sessionId, title, workspace, routerSession, and role.
 * @param {Session} session
 */
async function collectMailRows(session) {
  const email = session.email;
  const workspace = sessionWorkspace(session);
  /** @type {Map<string, { sessionId: string, title: string, workspace: string, routerSession: string, role: string }>} */
  const byId = new Map();
  const files = await listChatHistoryFiles({ email, workspace });
  for (const row of files) {
    const id = String(row?.sessionId || "");
    if (!id) continue;
    byId.set(id, {
      sessionId: id,
      title: row.title || "",
      workspace: row.workspace || workspace,
      routerSession: row.routerSession || "",
      role: row.role || "",
    });
  }
  for (const [id, live] of sessions) {
    if (isSubagentId(id) || sessionWorkspace(live) !== workspace) continue;
    if (!canAccessSession(live, email)) continue;
    const prev = byId.get(id);
    byId.set(id, {
      sessionId: id,
      title: (prev && prev.title) || live.listTitle || "",
      workspace,
      routerSession: live.routerSessionId || (prev && prev.routerSession) || "",
      role: live.role || (prev && prev.role) || "",
    });
  }
  return [...byId.values()];
}

/**
 * @param {Session} session
 * @param {string} sid
 */
async function mailSenderTitle(session, sid) {
  try {
    const loaded = await loadChatHistory({
      email: session.email,
      sessionId: sid,
      workspace: sessionWorkspace(session),
    });
    if (loaded?.title) return loaded.title;
  } catch (err) {
    console.error(
      "[personal-agent] mail title",
      err instanceof Error ? err.message : err
    );
  }
  if (session.listTitle) return session.listTitle;
  if (session.role === "thread" && session.voiceHistory !== "thread") {
    return withRoleTitlePrefix("thread", "", threadTitleChannel(session));
  }
  if (session.role) return withRoleTitlePrefix(session.role, "");
  return "Chat";
}

/**
 * iMessage or Teams, when this thread was started from that chat.
 * @param {Session|null|undefined} session
 */
function threadTitleChannel(session) {
  if (session?.teamsOrigin) return "teams";
  if (session?.imessageOrigin) return "imessage";
  if (session?.tiktokOrigin) return "tiktok";
  if (session?.instagramOrigin) return "instagram";
  const relay = String(session?.relayPlatform || "").trim().toLowerCase();
  if (relay === "teams" || relay === "imessage") return relay;
  return "";
}

/**
 * Mail one thread. Does not take UI focus. Errors are { ok:false, error }.
 * @param {string} fromSid
 * @param {string} targetSid
 * @param {string} text
 */
export async function deliverAgentMail(fromSid, targetSid, text, now = false) {
  try {
    const sender = sessions.get(fromSid);
    if (!sender) return { ok: false, error: "sender session not found" };
    const body = String(text || "").trim();
    if (!body) return { ok: false, error: "text required" };
    const targetId = sanitizeSessionId(targetSid);
    if (!targetId) return { ok: false, error: "invalid session id" };
    // One that wrote to this thread first gets its answer this way.
    const asked = (sender.messages || []).some((m) => isMessageRow(m) && m.mailFrom === targetId);
    if (isSubagentId(targetId) && !asked) return { ok: false, error: "that is a subagent. Write to one of yours with message_subagent" };
    if (targetId === sender.parentSessionId) return { ok: false, error: "that is the thread that started you. It gets your report when you are done" };
    const workspace = sessionWorkspace(sender);
    const target = await hydrateAgentSession(targetId, sender.email, { workspace });
    if (!target) return { ok: false, error: "target session not found" };
    if (sessionWorkspace(target) !== workspace) {
      return { ok: false, error: "different workspace" };
    }
    if (!canAccessSession(target, sender.email)) {
      return { ok: false, error: "forbidden" };
    }
    const title = await mailSenderTitle(sender, fromSid);
    const bubble = formatAgentMailBubble(title, body);
    const interrupt = agentMailInterrupts({ ...sender, sessionId: fromSid }, target) || (now && mailMayStop(fromSid, sender, target));
    return await messageAgent(
      targetId,
      sender.email,
      bubble,
      [],
      { client: "agent", workspace },
      interrupt,
      { mail: { fromSessionId: fromSid } }
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Origin and guest a thread needs after a restart. Thread text stays short.
 * @param {Session} session
 */
function channelOriginRecord(session) {
  const teams = session?.teamsOrigin;
  const imessage = session?.imessageOrigin;
  const tiktok = session?.tiktokOrigin;
  const instagram = session?.instagramOrigin;
  const kind = teams ? "teams" : imessage ? "imessage" : tiktok ? "tiktok" : instagram ? "instagram" : "";
  if (!kind) return null;
  const src = /** @type {Record<string, unknown>} */ (teams || imessage || tiktok || instagram);
  const clip = (value, max = 200) => String(value || "").trim().slice(0, max);
  const guest = session.guestCaller;
  const audience =
    guest?.audience && typeof guest.audience === "object" ? guest.audience : null;
  const viewers = Array.isArray(audience?.viewers)
    ? audience.viewers.map((v) => String(v || "").trim()).filter(Boolean).slice(0, 20)
    : [];
  return {
    kind,
    origin: {
      chat: clip(src.chat),
      chatId: clip(src.chatId),
      to: clip(src.to),
      handle: clip(src.handle),
      key: clip(src.key),
      chatGuid: clip(src.chatGuid),
      messageGuid: clip(src.messageGuid),
      text: clip(src.text, 2000),
      threadPreview: clip(src.threadPreview, 8000),
      ...(src.group === "1" || src.group === "0" ? { group: String(src.group) } : {}),
      ...(typeof src.groupName === "string" ? { groupName: clip(src.groupName, 80) } : {}),
      ...(clip(src.threadId) ? { threadId: clip(src.threadId) } : {}),
      ...(clip(src.chatType, 40) ? { chatType: clip(src.chatType, 40) } : {}),
      ...(Array.isArray(src.members) && src.members.length
        ? {
            members: src.members
              .map((v) => String(v || "").trim())
              .filter(Boolean)
              .slice(0, 12),
          }
        : {}),
    },
    guest: guest
      ? {
          displayName: clip(guest.displayName),
          slug: clip(guest.slug),
          ...(guest.familyAccess === true ? { familyAccess: true } : {}),
          audience: audience
            ? {
                kind: clip(audience.kind, 40),
                threadLabel: clip(audience.threadLabel),
                gradeWide: audience.gradeWide === true,
                viewers,
              }
            : null,
        }
      : null,
  };
}

/**
 * Put a stored channel back on a thread session.
 * @param {Session} session
 * @param {object|null|undefined} record
 */
export function applyStoredThreadChannel(session, record) {
  if (!session || !record || typeof record !== "object") return;
  const kind = String(record.kind || "");
  const origin = record.origin && typeof record.origin === "object" ? record.origin : null;
  if (kind === "teams" && origin) {
    session.teamsOrigin = origin;
    session.imessageOrigin = null;
    session.tiktokOrigin = null;
    session.instagramOrigin = null;
  } else if (kind === "imessage" && origin) {
    session.imessageOrigin = origin;
    session.teamsOrigin = null;
    session.tiktokOrigin = null;
    session.instagramOrigin = null;
  } else if (kind === "tiktok" && origin) {
    session.tiktokOrigin = origin;
    session.teamsOrigin = null;
    session.imessageOrigin = null;
    session.instagramOrigin = null;
  } else if (kind === "instagram" && origin) {
    session.instagramOrigin = origin;
    session.teamsOrigin = null;
    session.imessageOrigin = null;
    session.tiktokOrigin = null;
  }
  session.guestCaller = record.guest || null;
  if (kind === "teams" || kind === "imessage" || kind === "tiktok" || kind === "instagram") {
    session.relayPlatform = kind;
  }
}

/**
 * An app clarification still belongs in the calling chat while that reply
 * has not gone out. A later app message stays in the app.
 * @param {Session} session
 */
function channelReplyStillOwed(session) {
  if (session?.channelReplyOwed) return true;
  const ids = Array.isArray(session?.threadSessionIds) ? session.threadSessionIds : [];
  for (const id of ids) {
    const thread = sessions.get(id);
    if (!thread) continue;
    if (thread.channelReplyOwed) return true;
    if (
      thread.status === "running" &&
      (thread.teamsOrigin || thread.imessageOrigin || thread.tiktokOrigin || thread.instagramOrigin)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The next thread turn posts in the chat that called.
 * @param {Session} session
 */
function armThreadDelivery(session) {
  if (!session) return;
  if (session.teamsOrigin) session.teamsDeliverFinal = true;
  if (session.imessageOrigin) session.imessageDeliverFinal = true;
  if (session.tiktokOrigin) session.tiktokDeliverFinal = true;
  if (session.instagramOrigin) session.instagramDeliverFinal = true;
}

/** How long a killed channel turn can sit unanswered and still be restarted. */
export const UNANSWERED_CHANNEL_MAX_AGE_MS = 8 * 60 * 60 * 1000;

/**
 * A router's thread whose last line is the mention, with no reply after it.
 * That is a turn the worker died in the middle of.
 * @param {object|null|undefined} meta
 * @param {object[]|null|undefined} messages
 * @param {number} nowMs
 * @param {number} [maxAgeMs]
 */
export function channelTurnNeedsResume(meta, messages, nowMs, maxAgeMs = UNANSWERED_CHANNEL_MAX_AGE_MS) {
  if (!meta || meta.role !== "thread") return false;
  const kind = meta.channelOrigin && meta.channelOrigin.kind;
  if (kind !== "teams" && kind !== "imessage" && kind !== "tiktok" && kind !== "instagram") {
    return false;
  }
  const updated = Date.parse(meta.updated || "");
  if (!Number.isFinite(updated) || !Number.isFinite(nowMs)) return false;
  const age = nowMs - updated;
  if (age < -120_000 || age > maxAgeMs) return false;
  if (!Array.isArray(messages) || !messages.length) return false;
  const last = messages.findLast((m) => !isSubagentRow(m));
  if (!last || last.role !== "user") return false;
  return Boolean(String(last.content || "").trim());
}

/**
 * @param {{ nowMs?: number, maxAgeMs?: number, dirs?: { dir: string, email: string, workspace: string }[] }} [opts]
 */
export async function findUnansweredChannelThreads(opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : UNANSWERED_CHANNEL_MAX_AGE_MS;
  const dirs =
    Array.isArray(opts.dirs) && opts.dirs.length
      ? opts.dirs
      : [
          { dir: chatHistoryAbsDir(YAN_EMAIL, ""), email: YAN_EMAIL, workspace: "" },
          { dir: chatHistoryAbsDir(YAN_EMAIL, "jype"), email: YAN_EMAIL, workspace: "jype" },
          {
            dir: chatHistoryAbsDir("you@example.com", ""),
            email: "you@example.com",
            workspace: "",
          },
        ].filter((row) => row.dir);
  /** @type {{ sessionId: string, email: string, workspace: string, kind: string, updated: string }[]} */
  const hits = [];
  for (const row of dirs) {
    let names = [];
    try {
      names = await readdir(row.dir);
    } catch (err) {
      if (err && /** @type {{ code?: string }} */ (err).code === "ENOENT") continue;
      throw err;
    }
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const abs = join(row.dir, name);
      let st;
      try {
        st = await stat(abs);
      } catch {
        continue;
      }
      if (nowMs - st.mtimeMs > maxAgeMs + 120_000) continue;
      if (st.mtimeMs - nowMs > 120_000) continue;
      let text = "";
      try {
        text = await readFile(abs, "utf8");
      } catch {
        continue;
      }
      const meta = parseChatHistoryMeta(text);
      const messages = parseChatHistoryMessages(text);
      if (!channelTurnNeedsResume(meta, messages, nowMs, maxAgeMs)) continue;
      const sessionId = sanitizeSessionId(name.slice(0, -3));
      if (!sessionId) continue;
      hits.push({
        sessionId,
        email: meta.email || row.email,
        workspace: meta.workspace || row.workspace || "",
        kind: String(meta.channelOrigin.kind),
        updated: meta.updated || "",
      });
    }
  }
  hits.sort((a, b) => (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : 0));
  return hits;
}

/**
 * Attach to a saved T3 thread and stay on it until its delegates finish.
 * A live run is left alone. An unanswered delegate result prompts that thread.
 * @param {string} sessionId
 * @param {string} email
 * @param {string} [prompt]
 * @param {() => MentionCharge[]} [takeCharges] mentions the thread still has to
 *   answer. Asked for only when the watch starts.
 */
export async function startDelegatedWatch(sessionId, email, prompt = "", takeCharges = () => []) {
  const sid = String(sessionId || "").trim();
  const normalized = canonicalizeEmail(email);
  if (!sid || !normalized) return false;
  let session = sessions.get(sid);
  if (!session) session = await hydrateAgentSession(sid, normalized);
  if (!session) return false;
  if (session.status === "running" || session.runPromise) return false;
  const threadId = String(session.cursorAgentId || "").trim();
  if (!threadId) return false;
  let model;
  try {
    model = modelSelection(guestTurnModelSpec(session, false));
  } catch {
    model = copyModelSpec(GUEST_SONNET_SPEC);
  }
  let agent;
  try {
    agent = await resumeT3LocalAgent({
      agentId: threadId,
      model,
      cwd: REPO_ROOT,
    });
  } catch (err) {
    console.warn(
      `[personal-agent] delegate watch resume failed for ${threadId}: ${err instanceof Error ? err.message : err}`
    );
    session.cursorAgentId = "";
    session.replayUiTranscript = true;
    agent = await createLocalAgent({
      model,
      cwd: REPO_ROOT,
      role: session.role,
    });
  }
  restoreSender(session);
  session.agent = agent;
  session.cursorAgentId = String(agent?.agentId || threadId);
  if (typeof agent?.watch !== "function") return false;
  const text = String(prompt || "").trim();
  const live = text
    ? await t3ThreadHasLiveRun(session.cursorAgentId).catch(() => false)
    : false;
  // The router that started this thread waits for it too.
  if (session.routerSessionId) {
    await hydrateAgentSession(session.routerSessionId, normalized, { workspace: session.workspace });
  }
  session.workingLabel = "Working";
  const watchOnly = !text || live;
  kickoffTurn(sid, session, {
    prompt: watchOnly ? "" : text,
    images: [],
    model,
    normalized,
    nowContext: null,
    attachmentCount: 0,
    sessionAttachmentCount: 0,
    bubble: "",
    charges: takeCharges(),
    delegateWatch: watchOnly,
    teamsDeliverFinal: false,
    imessageDeliverFinal: false,
    tiktokDeliverFinal: false,
    instagramDeliverFinal: false,
  });
  notifyTurnFinished(session, sid, { status: "running" });
  console.log(`[personal-agent] delegate watch session=${sid} thread=${session.cursorAgentId}`);
  return true;
}

/**
 * Restart path. The file is written while a turn is still holding for a delegate.
 * @param {{ charges?: MentionCharge[] }} [opts] charges: from lostMentionCharges.
 *   A watch takes the ones its chat was at work on.
 * @returns {Promise<string[]>}
 */
export async function resumeDelegatedWatches(opts = {}) {
  /** @type {string[]} */
  const started = [];
  for (const row of listDelegateWatches()) {
    try {
      const ok = await startDelegatedWatch(row.sessionId, row.email, row.prompt || "", () =>
        takeLostCharges(opts.charges, row.sessionId, (charge) => charge.since > 0)
      );
      if (ok) started.push(row.sessionId);
    } catch (err) {
      console.error("[personal-agent] delegate watch", row.sessionId, err);
    }
  }
  return started;
}

/**
 * @param {MentionCharge[]|undefined} charges
 * @param {string} sessionId
 * @param {(charge: MentionCharge) => boolean} want
 */
function takeLostCharges(charges, sessionId, want) {
  /** @type {MentionCharge[]} */
  const taken = [];
  for (let i = (charges?.length || 0) - 1; i >= 0; i--) {
    if (charges[i].sessionId !== sessionId || !want(charges[i])) continue;
    taken.unshift(...charges.splice(i, 1));
  }
  return taken;
}

/** How often to look at a model thread that outlived the worker. */
const LOST_THREAD_POLL_MS = 15_000;

/**
 * Mentions a dead worker left that no chat took back. A model thread runs
 * inside T3 and can outlive the worker, so its answer may still land. Wait for
 * that, then settle by what the chat got. The rows stay on disk until then.
 * @param {MentionCharge[]} charges
 * @param {{ isWorking?: typeof t3ThreadIsWorking, pollMs?: number }} [deps]
 */
export async function settleLostMentions(charges, deps = {}) {
  const isWorking = deps.isWorking || t3ThreadIsWorking;
  // The thread can have answered someone else since. The records say whose reply went out.
  const answered = (charge) =>
    charge.work
      ? subagentTasks((task) => task.parentId === charge.sessionId && task.answered === true && owedKey(task) === charge.work).some(
          (task) => (task.since || 0) >= charge.since
        )
      : mentionWasAnswered(charge);
  await Promise.all(
    charges.splice(0).map(async (charge) => {
      while (!(await answered(charge))) {
        const working = await Promise.all(charge.threads.map((id) => isWorking(id)));
        // Its subagents can still be at work, and the answer comes after them.
        const waits = unsettledSubagents(charge.sessionId).some((task) => task.owed);
        if (!working.includes(true) && !waits) break;
        await new Promise((resolve) => setTimeout(resolve, deps.pollMs || LOST_THREAD_POLL_MS));
      }
      await settleMentions([charge], await answered(charge));
    })
  );
}

/**
 * Start channel threads that died before they posted. One pass per process.
 * @param {{ nowMs?: number, maxAgeMs?: number, dirs?: { dir: string, email: string, workspace: string }[], lost?: Map<string, import("./chat-models.js").AppTurn>, charges?: MentionCharge[] }} [opts]
 */
export async function resumeUnansweredChannelThreads(opts = {}) {
  /** @type {Map<string, import("./chat-models.js").AppTurn>} */
  const lost = opts.lost || new Map();
  try {
    return await resumeUnansweredNow(opts, lost);
  } finally {
    // The rest have nobody to answer them. Those uses come back.
    for (const turn of lost.values()) await settleAppTurn(turn, { answered: false });
  }
}

/**
 * True when a restart sends a mention's newest message again. The agent had not
 * begun on it. The chat only shows what the agent chose to send, so T3 has to
 * say. Otherwise its run can still be going, and recoverChat follows it.
 * @param {Session} session
 */
function mentionNeedsResend(session) {
  const last = session.messages.findLast((m) => !isSubagentRow(m));
  if (last?.role !== "user") return false;
  const since = Date.parse(last.at || "");
  return !(
    updatesAreChosen(session) &&
    loadT3ChatSendEvents(session.cursorAgentId).some((event) => Date.parse(event.at) >= since)
  );
}

async function resumeUnansweredNow(opts, lost) {
  const hits = await findUnansweredChannelThreads(opts);
  /** @type {string[]} */
  const started = [];
  for (const hit of hits) {
    try {
      const session = await hydrateAgentSession(hit.sessionId, hit.email, {
        workspace: hit.workspace,
      });
      if (!session || session.role !== "thread") continue;
      if (session.status === "running") continue;
      const last = session.messages.findLast((m) => !isSubagentRow(m));
      if (!last || last.role !== "user") continue;
      const text = String(last.content || "").trim();
      if (!text || !mentionNeedsResend(session)) continue;
      // The message says who wrote it. The thread can have had other people since it began.
      session.ownerWork = last.from?.duringOwnerWork === true;
      const from = senderFromRecord(last.from, session.guestCaller);
      session.cursorAgentId = "";
      session.agent = null;
      session.replayUiTranscript = true;
      // Typed in the app: same model, same charge, and no post in the channel.
      const appTurn = lost.get(hit.sessionId);
      if (!appTurn) armThreadDelivery(session);
      // The last line is the newest mention. If its turn had begun, any other
      // one in that turn is answered with it. One still in the queue is alone.
      const mine = (opts.charges || []).filter((charge) => charge.sessionId === hit.sessionId);
      const newest = mine[mine.length - 1];
      const charges = appTurn
        ? []
        : mine.filter((charge) => charge === newest || (newest.since > 0 && charge.since > 0));
      console.log(
        `[personal-agent] resume unanswered ${hit.kind} session=${hit.sessionId} at=${hit.updated}`
      );
      await messageAgent(
        hit.sessionId,
        hit.email,
        text,
        [],
        { client: hit.kind, workspace: hit.workspace },
        false,
        {
          reuseLastUser: true,
          charges,
          ...(appTurn ? { appTurn } : {}),
          ...(from ? { from } : {}),
        }
      );
      takeLostCharges(opts.charges, hit.sessionId, (charge) => charges.includes(charge));
      lost.delete(hit.sessionId);
      started.push(hit.sessionId);
    } catch (err) {
      console.error("[personal-agent] resume unanswered", hit.sessionId, err);
    }
  }
  return started;
}

/**
 * Pick up the chat messages a dead worker was at work on. T3 is another
 * process, so the model is often still working, or done by now. Those turns go
 * on as if nothing happened. One that T3 lost too ends with the error and its
 * Resume button. A message the model never got is sent again by itself.
 *
 * Call it before the port opens, so no client sees these chats as idle.
 */
export async function recoverOpenTurns() {
  /** @type {Map<string, import("./open-turns.js").OpenTurn[]>} */
  const chats = new Map();
  for (const row of listOpenTurns()) chats.set(row.sessionId, [...(chats.get(row.sessionId) || []), row]);
  await Promise.all(
    [...chats].map(async ([sid, rows]) => {
      try {
        await recoverChat(sid, rows);
      } catch (err) {
        // The rows stay, so the next start tries again. Nobody pays for them.
        console.error("[personal-agent] recover", sid, err);
        for (const row of rows) await refundOpenTurn(row);
      }
    })
  );
  await recoverSubagents();
}

/** @param {import("./open-turns.js").OpenTurn} row */
async function refundOpenTurn(row) {
  await settleAppTurn(await pendingAppTurn(row.chargeId), { answered: false });
}

/**
 * @param {string} sid
 * @param {import("./open-turns.js").OpenTurn[]} rows oldest first
 */
async function recoverChat(sid, rows) {
  const [{ email, workspace, root }] = rows;
  const session = await hydrateAgentSession(sid, email, { workspace, root });
  if (session && root) session.historyRoot = root;
  if (session) await hydrateUploads(session);
  /** @param {import("./open-turns.js").OpenTurn} row */
  const drop = async (row) => {
    closeOpenTurn(row.id);
    await refundOpenTurn(row);
  };
  /** @param {import("./open-turns.js").OpenTurn} row @param {number} from */
  const findSent = (row, from = 0) =>
    session.messages.findLastIndex(
      (m, i) =>
        i >= from &&
        isMessageRow(m) &&
        String(m.content || "").trim() === (row.text || (row.files?.length ? "" : "(attachment)")) &&
        normalizeChatFiles(m.files).map((f) => f.name).join() === normalizeChatFiles(row.files).map((f) => f.name).join()
    );
  /** The turn ends here, with its error. @param {import("./open-turns.js").OpenTurn} row @param {ChatMessage} sent */
  const showError = async (row, sent) => {
    const { end } = replyBlock(session.messages, session.messages.indexOf(sent));
    /** @type {ResumeMark} */
    const resume = { id: row.id, by: senderKey(row.sender) };
    if (row.kind) Object.assign(resume, { kind: row.kind, since: row.since, threads: row.threads });
    if (row.choice) resume.choice = row.choice;
    const ui = sentPage(row.ui);
    if (ui) resume.ui = ui;
    session.messages.splice(end, 0, stampMessage("assistant", CUT_REPLY, undefined, { endOfTurn: true, resume }));
    await persistSessionHistory(sid, session);
    await drop(row);
  };

  const running = rows.findLast((row) => !row.queued);
  const waiting = [];
  // On disk a waiting message is the last thing in the chat. One that is not
  // there was never accepted, and its sender was told so.
  for (const row of rows.filter((r) => r.queued).reverse()) {
    const at = session ? findSent(row) : -1;
    if (at < 0) {
      await drop(row);
      continue;
    }
    waiting.unshift({ row, sent: session.messages[at] });
    if (!row.resumes) session.messages.splice(at, 1);
  }
  for (const row of rows) if (!row.queued && row !== running) await drop(row);

  if (running?.wake) {
    const [task] = subagentTasks((row) => row.wakeId === running.wake && row.delivery === "delivered");
    if (!session || !running.thread || !task) {
      if (session) dropWake(session, running.wake);
      await drop(running);
    } else {
      const sent = stampMessage("user", "", null, { scratch: true, wake: true, from: senderRecord(task.sender, { via: "mail", agent: true }), at: new Date(running.sentAt).toISOString() });
      session.messages.push(sent);
      moveLastToSendTime(session.messages, sent.at);
      await followOpenTurn(sid, session, running, sent, task);
    }
  } else if (running?.mention) {
    const sent = session?.messages.findLast(isMessageRow);
    // One that is sent again is resumeUnansweredChannelThreads's.
    // A subagent can work for a long time before its first word, so T3 is asked.
    const task = isSubagentId(sid) ? latestTask(sid) : undefined;
    if (!sent || !running.thread || (!task && mentionNeedsResend(session))) await drop(running);
    else await followOpenTurn(sid, session, running, sent, task);
  } else if (running) {
    const at = session ? findSent(running) : -1;
    const sent = session?.messages[at];
    if (!sent || session.messages.some((m) => (m.resume || m.blocked)?.id === running.id)) await drop(running);
    else if (running.thread) await followOpenTurn(sid, session, running, sent);
    else if (running.resumes || running.resent) await showError(running, sent);
    else {
      session.messages.splice(at, 1);
      waiting.unshift({ row: running, sent });
    }
  }
  for (const { row, sent } of waiting) {
    if (row.resumes) await showError(row, sent);
    else if (!(await sendAgain(sid, session, row))) {
      session.messages.push(sent);
      await showError(row, sent);
    }
  }
}

/**
 * Watch a message that T3 has, as its own worker would have.
 * @param {string} sid
 * @param {Session} session
 * @param {import("./open-turns.js").OpenTurn} row
 * @param {ChatMessage} sent
 * @param {import("./subagents.js").SubagentTask} [task] what it is for, when no person sent it
 */
async function followOpenTurn(sid, session, row, sent, task) {
  const app = await pendingAppTurn(row.chargeId);
  const work = row.wake && task ? wakeWork(session, subagentTasks((one) => one.wakeId === row.wake), row.wake) : null;
  const model = modelSelection(app?.spec || work?.model || guestTurnModelSpec(session, false));
  keepReplySoFar(session, sent);
  session.cursorAgentId = row.thread;
  session.workingLabel = WORKING_LABEL_DEFAULT;
  if (task) Object.assign(session, { promptSender: task.sender, ownerWork: task.ownerWork });
  else restoreSender(session, sent);
  /** @type {TurnOpts} */
  const turn = {
    ...(work ? { work } : {}),
    ...(work ? { channelWatchSince: row.sentAt } : {}),
    prompt: "",
    images: [],
    model,
    normalized: row.sender || row.email,
    nowContext: null,
    attachmentCount: 0,
    sessionAttachmentCount: 0,
    bubble: row.text,
    files: row.files,
    sender: row.sender,
    speaker: accountSpeaker(row.sender),
    asker: row.sender,
    openId: row.id,
    ui: sentPage(row.ui),
    choice: row.choice,
    follow: { thread: row.thread, sentAt: row.sentAt },
    resume: { kind: row.kind, since: row.since, threads: row.threads, sent },
    ...(app ? { app } : {}),
  };
  if (work?.owed) {
    armThreadDelivery(session);
    claimChannelDelivery(session, turn);
  }
  kickoffTurn(sid, session, turn);
  notifyTurnFinished(session, sid, { status: "running" });
  console.log(`[personal-agent] following session=${sid} thread=${row.thread}`);
}

/**
 * @param {string} sid
 * @param {Session} session
 * @param {import("./open-turns.js").OpenTurn} row
 */
async function sendAgain(sid, session, row) {
  const files = uploadsNamed(session, normalizeChatFiles(row.files));
  if (row.resent || files.length < (row.files?.length || 0)) return false;
  const appTurn = await pendingAppTurn(row.chargeId);
  try {
    await messageAgent(sid, row.sender, row.text, [], row.ui, false, {
      // It is paid for, unless a reboot emptied the limits file.
      app: !appTurn,
      appTurn,
      modelChoice: row.choice,
      sender: row.sender,
      asker: row.sender,
      openId: row.id,
      resend: { files },
    });
    return true;
  } catch (err) {
    console.error("[personal-agent] send again", sid, err);
    return false;
  }
}

/** Reuse a topic match only when that thread's last work is under a day. */
export const THREAD_REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * When this thread last did something. A running or queued thread counts as now.
 * @param {object|null|undefined} session
 * @param {number} nowMs
 */
export function threadLastWorkMs(session, nowMs) {
  if (!session) return NaN;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (session.status === "running") return now;
  if (Array.isArray(session.turnQueue) && session.turnQueue.length > 0) return now;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  let latest = NaN;
  for (const message of messages) {
    const at = Date.parse(message?.at || "");
    if (Number.isFinite(at) && !(at <= latest)) latest = at;
  }
  return latest;
}

/**
 * True when the last work is less than 24 hours old.
 * Exactly 24 hours is too old, and a missing time is too old.
 * @param {object|null|undefined} session
 * @param {number} [nowMs]
 * @param {number} [maxAgeMs]
 */
export function threadWorkIsRecent(
  session,
  nowMs = Date.now(),
  maxAgeMs = THREAD_REUSE_MAX_AGE_MS
) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs)) return false;
  const last = threadLastWorkMs(session, nowMs);
  if (!Number.isFinite(last)) return false;
  return nowMs - last < maxAgeMs;
}

/** @param {Session} session */
function isVoiceRouter(session) {
  return session.voiceMode === true || session.voiceHistory === "router" || session.voiceHistory === "transcript";
}

/**
 * What a router's mention runs on. The server takes it from the command in the
 * message, or from the pick of a recording or an app message. A router with no
 * saved command counts as a plain @agent.
 * @param {Session} router
 */
function mentionSpec(router) {
  if (router.pendingApp?.spec) return copyModelSpec(router.pendingApp.spec);
  if (isVoiceRouter(router)) {
    return router.pendingVoiceChoice ? specForChoice(router.pendingVoiceChoice) : copyModelSpec(VOICE_LIVE_MODEL_SPEC);
  }
  return specForModelLock(router.modelLock) || mentionModelSpec("agent");
}

/**
 * The model a thread is on, by its saved lock or its voice pick. Empty when
 * nothing says it, or when someone picked another model in it later.
 * @param {Session} thread
 */
function threadModel(thread) {
  const picks = thread.modelChoices || {};
  const own =
    choiceFromSpec(thread.voiceModelSpec)?.model ||
    (thread.voiceHistory === "thread" && picks[thread.email]?.model) ||
    choiceFromSpec(specForModelLock(thread.modelLock))?.model ||
    "";
  return Object.values(picks).every((pick) => pick?.model === own) ? own : "";
}

/**
 * The one rule for which thread a router may use: the thread is on the model
 * of the mention. The level does not matter. A thread can still write to one on
 * another model with message_agent, and that does not come through here.
 * @param {Session} thread
 * @param {ReturnType<typeof mentionSpec>} spec
 */
function runsOnMentionModel(thread, spec) {
  const model = threadModel(thread);
  return model !== "" && model === choiceFromSpec(spec)?.model;
}

/** Disk hydrates per roster. Newest ids first. Older files stay off this prompt. */
const ROSTER_DISK_HYDRATES = 20;

/** @param {Session} thread @param {string} id */
function rosterTitle(thread, id) {
  return String(thread.listTitle || id).replace(/^(?:Voice router|Thread|Router|Voice|iMessage|Teams):\s*/i, "");
}

/**
 * This router's threads, newest first. Loads one that is only on disk after a
 * restart. Threads whose last work is 24 hours old or older are left off.
 * A CloudStorage timeout used to throw out of the Teams mention and the
 * poller sent the same message again.
 * @param {Session} session
 * @param {number} [maxDiskReads]
 */
async function recentThreads(session, maxDiskReads = ROSTER_DISK_HYDRATES) {
  /** @type {[string, Session][]} */
  const found = [];
  const ids = Array.isArray(session?.threadSessionIds) ? session.threadSessionIds : [];
  const nowMs = Date.now();
  let diskReads = 0;
  let cloudDown = false;
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i];
    let thread = sessions.get(id);
    if (!thread) {
      if (cloudDown || diskReads >= maxDiskReads) continue;
      diskReads += 1;
      try {
        thread = await hydrateAgentSession(id, session.email, {
          workspace: sessionWorkspace(session),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[personal-agent] thread roster", id, message);
        if (isCloudTimeout(err) || isTransientCloudError(err)) {
          preferCloudBackup();
          cloudDown = true;
        }
        continue;
      }
    }
    if (!threadWorkIsRecent(thread, nowMs)) continue;
    if (thread) found.push([id, thread]);
  }
  return found;
}

/**
 * Titles the router uses to tell a correction from a new topic.
 * @param {Session} session
 */
async function threadRosterLines(session) {
  const spec = mentionSpec(session);
  return (await recentThreads(session))
    .filter(([, thread]) => runsOnMentionModel(thread, spec))
    .map(([id, thread]) => `- ${id}: ${rosterTitle(thread, id)} (${thread.status || "idle"})`)
    .join("\n");
}

/** How long after its last work a run can still be corrected from another chat. */
const REDIRECT_AFTER_MS = 10 * 60 * 1000;

/**
 * Whose message began the work a thread is on. A message in the middle of it
 * does not change that. Null for mail, and after a restart when the thread had
 * more than one person, because then nothing says who it was.
 * @param {Session} session
 */
function runStarter(session) {
  if (session.startedBy !== undefined) return session.startedBy;
  const rows = (session.messages || []).filter(isMessageRow);
  const people = rows.map((m) => (m.from?.via === "mail" ? null : senderFromRecord(m.from, session.guestCaller)));
  const [first] = people;
  return first && people.every((from) => personKey(from) === personKey(first)) ? first : null;
}

/** The app and the id of the chat a thread answers in. @param {Session} session */
function replyChat(session) {
  const kind = originKind(session);
  const origin = kind ? originForChannel(session, kind) : null;
  return `${kind}:${origin?.chatId || origin?.to || ""}`;
}

/** True in a group, false in a DM, null when the chat does not say. @param {Session} session */
function inGroup(session) {
  const kind = originKind(session);
  return kind ? channelOriginIsGroup(kind, originForChannel(session, kind)) : null;
}

/** @param {Session} session */
function replyChatName(session) {
  const kind = originKind(session);
  const origin = originForChannel(session, kind);
  return `the ${channelName(kind)} chat "${origin?.chat || origin?.to || origin?.chatId || "?"}"`;
}

/**
 * True when the person who sent this router's mention began the work of a
 * thread that is not this router's, and it is going or just ended. The person
 * is the account the server checked, see personKey. Yan's unfinished request
 * stays Yan's. Runs from the web, the app, a voice call and a schedule have no
 * mention behind them and are left out.
 * @param {string} routerSid
 * @param {Session} router
 * @param {Session|null|undefined} thread
 * @param {import("./subagent-rules.js").PromptSender|null|undefined} from who sent the mention
 */
function startedElsewhere(routerSid, router, thread, from) {
  const who = personKey(from);
  if (!who || !originKind(router) || router.mentionPostsToChannel === false) return false;
  if (thread?.role !== "thread" || thread.voiceHistory || !originKind(thread)) return false;
  if (String(thread.routerSessionId || "") === routerSid) return false;
  if (personKey(runStarter(thread)) !== who || (thread.ownerWork && !from.operator)) return false;
  if (thread.turnQueue?.some((turn) => !turn.channelNudge)) return false;
  // One that was moved to this chat goes on here like any other thread.
  const movedHere = !thread.routerSessionId && replyChat(thread) === replyChat(router);
  return threadWorkIsRecent(thread, Date.now(), movedHere ? undefined : REDIRECT_AFTER_MS);
}

/**
 * True when a mention on this router may take over such a thread.
 * @param {string} routerSid
 * @param {Session} router
 * @param {Session|null|undefined} thread
 * @param {import("./subagent-rules.js").PromptSender|null|undefined} from who sent the mention
 * @param {ReturnType<typeof mentionSpec>} spec
 */
function mayRedirect(routerSid, router, thread, from, spec) {
  return startedElsewhere(routerSid, router, thread, from) && runsOnMentionModel(thread, spec);
}

/**
 * True when mail from this thread may stop another one in the middle of its
 * work: the person it works for began that work. A command with a cap is not
 * steered through another command.
 * @param {string} sid
 * @param {Session} session
 * @param {Session} target
 */
function mailMayStop(sid, session, target) {
  const from = turnWork(session).sender;
  if (!from || !startedElsewhere(sid, session, target, from)) return false;
  const lock = String(target.modelLock || "");
  return lock !== "" && (lock === session.modelLock || from.operator || (lock.startsWith("agent") && commandIsUncapped(personKey(from), lock)));
}

/** Where a thread of another router works, for the router or a new thread. @param {Session} thread @param {Session} router */
function placeFor(thread, router) {
  return replyChat(thread) === replyChat(router) ? "in this chat" : `from ${replyChatName(thread)}`;
}

/**
 * The work this person has in other chats, for the router. It is only in the
 * router's own prompt, and a router posts nothing.
 * @param {string} routerSid
 * @param {Session} router
 */
function redirectLines(routerSid, router) {
  const spec = mentionSpec(router);
  return [...sessions]
    .filter(([, thread]) => mayRedirect(routerSid, router, thread, router.pendingFrom, spec))
    .map(([id, thread]) => `- ${id}: ${rosterTitle(thread, id)} (${thread.status === "running" ? "running" : "finished"}, ${placeFor(thread, router)})`)
    .reverse()
    .join("\n");
}

/** How many threads of other models a new thread is told about, and how many of each router are read from disk for it. */
const EARLIER_WORK_MAX = 5;

/**
 * Recent work the mention could be about that is on another model, so no router
 * can hand it over: this chat's threads, and what the same person started in
 * another chat. The new thread gets where each one is saved, for a message such
 * as "try this again". A thread that already has the conversation hears only of
 * what is still running, for a message such as "stop".
 * @param {string} routerSid
 * @param {Session} router
 * @param {import("./subagent-rules.js").PromptSender|null} who
 * @param {ReturnType<typeof mentionSpec>} spec
 * @param {boolean} [runningOnly]
 */
async function earlierWork(routerSid, router, who, spec, runningOnly = false) {
  if (!originKind(router)) return "";
  try {
    /** @type {Map<string, Session>} */
    const found = new Map(await recentThreads(router, EARLIER_WORK_MAX));
    const key = String(router.routerKey || "");
    const chatKey = key.slice(0, key.lastIndexOf(":") + 1);
    for (const kind of chatKey ? ["agent", "agent+", "agent!", "agent$"] : []) {
      const row = await readRouter(chatKey + kind);
      if (!row || row.sessionId === routerSid) continue;
      const other = await hydrateAgentSession(row.sessionId, row.email || router.email, { workspace: row.workspace });
      if (!other) continue;
      for (const [id, thread] of await recentThreads(other, EARLIER_WORK_MAX)) found.set(id, thread);
    }
    for (const [id, thread] of sessions) {
      if (startedElsewhere(routerSid, router, thread, who)) found.set(id, thread);
    }
    const now = Date.now();
    return earlierWorkNote(
      [...found]
        .filter(([, thread]) => !runsOnMentionModel(thread, spec) && (!runningOnly || thread.status === "running"))
        .sort(([, a], [, b]) => threadLastWorkMs(b, now) - threadLastWorkMs(a, now))
        .slice(0, EARLIER_WORK_MAX)
        .map(([id, thread]) => ({
          id,
          title: rosterTitle(thread, id),
          state: thread.status === "running" ? "running" : "finished",
          place: placeFor(thread, router),
          file: join(chatHistoryAbsDir(thread.email, sessionWorkspace(thread)), `${id}.md`),
        }))
    );
  } catch (err) {
    console.error("[personal-agent] earlier work", err instanceof Error ? err.message : err);
    return "";
  }
}

/**
 * Move a thread to the chat its person wrote from. It leaves the old chat's
 * router and joins no other one, so only that person can go on with it. The
 * people of neither chat can reach what was said in the other.
 * @param {string} sid
 * @param {Session} thread
 * @param {Session} router
 * @param {import("./subagent-rules.js").PromptSender|null|undefined} from who sent the mention
 */
async function moveThreadToChat(sid, thread, router, from) {
  const oldRouterId = String(thread.routerSessionId || "");
  const old = { email: thread.email, workspace: sessionWorkspace(thread), root: thread.historyRoot };
  // Its turn is stopped by now, so a file that will not load or move cannot end this.
  const failed = (err) => {
    console.error("[personal-agent] move thread", sid, err instanceof Error ? err.message : err);
    return null;
  };
  const oldRouter = oldRouterId
    ? await hydrateAgentSession(oldRouterId, old.email, { workspace: old.workspace, root: old.root }).catch(failed)
    : null;
  if (oldRouter) {
    oldRouter.threadSessionIds = (oldRouter.threadSessionIds || []).filter((id) => id !== sid);
    touchRouterChat(thread);
    await persistSessionHistory(oldRouterId, oldRouter);
  }
  // Yan's work takes the name of the DM it moves to, and none in a group.
  const group = inGroup(router);
  const starter = group ? from?.operator && from.name : group === false && router.starter;
  Object.assign(thread, chatOfRouter(router), {
    ...(starter ? { starter } : {}),
    routerSessionId: "",
    channelReplyOwed: "",
    guestCaller: from?.guest || null,
    // A reminder to post in the old chat.
    turnQueue: (thread.turnQueue || []).filter((turn) => !turn.channelNudge),
  });
  // All of a shared workspace can open its chats, and this one now has a private message.
  if (old.workspace === "jype" && sessionWorkspace(router) !== "jype") {
    thread.email = router.email;
    thread.workspace = sessionWorkspace(router);
    // It was pinned for the JYPE list only.
    thread.ephemeralPinned = thread.appSpoke === true;
    await moveChatHistory({ ...old, sessionId: sid }, { email: thread.email, workspace: thread.workspace }).catch(failed);
    notifyHomeClients(old.email, "change", { source: "agent", sessionId: sid, status: "stopped", workspace: old.workspace });
    await moveSubagents(sid, thread, old).catch(failed);
  }
  // The work this person has going answers there now. Nobody else's does.
  for (const task of unsettledSubagents(sid)) {
    const asked = personKey(task.sender);
    const theirs = asked !== "" && asked === personKey(from);
    changeSubagentTasks([task], theirs ? { chat: replyChat(thread) } : { owed: false });
  }
  await persistSessionHistory(sid, thread);
}

/**
 * What a subagent did is as private as its thread, so it moves along, with
 * everything under it.
 * @param {string} sid
 * @param {Session} thread already in its new place
 * @param {{ email: string, workspace: string, root?: string }} old
 */
async function moveSubagents(sid, thread, old) {
  const to = { email: thread.email, workspace: sessionWorkspace(thread) };
  const under = (id) => [...new Set(subagentTasks((task) => task.parentId === id).map((task) => task.childId))].flatMap((kid) => [kid, ...under(kid)]);
  // First of all, the records. From here on nobody opens one in the old place, whatever its file does.
  const below = new Set(under(sid));
  changeSubagentTasks(subagentTasks((task) => below.has(task.childId)), { email: to.email, workspace: to.workspace, leftIn: old });
  for (const id of below) Object.assign(sessions.get(id) || {}, to);
  const shown = (thread.messages || []).flatMap((m) => m.subagentResults || []).map((row) => row.sessionId);
  for (const id of new Set([...shown, ...below])) await moveSubagent(id, to, old);
}

/**
 * Move one, and try until it works. A worker that starts goes on with it.
 * @param {string} id
 * @param {{ email: string, workspace: string }} to
 * @param {{ email: string, workspace: string, root?: string }} old
 * @param {number} [tries]
 */
async function moveSubagent(id, to, old, tries = 1) {
  try {
    // A later try can find that it was written to in the new place already.
    const there = await hydrateAgentSession(id, to.email, { workspace: to.workspace, root: old.root });
    const child = there || (await hydrateAgentSession(id, old.email, { workspace: old.workspace, root: old.root, moving: true }));
    if (child) Object.assign(child, to);
    await moveChatHistory({ ...old, sessionId: id }, to);
    // It can have been written to in the new place already.
    if (child) await persistSessionHistory(id, child);
    changeSubagentTasks(subagentTasks((task) => task.childId === id && Boolean(task.leftIn)), { leftIn: undefined });
    if (!child) return;
    notifyHomeClients(old.email, "change", { source: "agent", sessionId: id, status: "stopped", workspace: old.workspace });
    await moveSubagents(id, child, old);
  } catch (err) {
    console.error("[personal-agent] move subagent", id, err instanceof Error ? err.message : err);
    setTimeout(() => void moveSubagent(id, to, old, tries + 1), Math.min(parentRetryMs * tries, PARENT_RETRY_MAX_MS)).unref?.();
  }
}

/**
 * True when the record of a subagent says that its chat is in another place
 * than this one. The file can still be here, and nobody may open it.
 * @param {string} id
 * @param {string} email
 * @param {string} workspace
 */
function subagentIsElsewhere(id, email, workspace) {
  const task = isSubagentId(id) ? latestTask(id) : undefined;
  if (!task) return false;
  const [has, asked] = [task.workspace, workspace].map(normalizeJypeWorkspace);
  return has !== asked || (has !== "jype" && canonicalizeEmail(task.email) !== canonicalizeEmail(email));
}

/**
 * Poller retry of a mention start() already left on this router.
 * A fallback thread here posts another chat reply, then the same start throws.
 * @param {Session|null|undefined} session
 * @param {unknown} text
 */
export function routerRetryingSameMention(session, text) {
  if (!session || session.role !== "router") return false;
  if (session.mentionRouted === true) return false;
  const pending = String(session.pendingMention || "").trim();
  const next = String(text || "").trim();
  return Boolean(pending) && pending === next;
}

/**
 * Where a thread answers when it works for this router's chat.
 * @param {Session} router
 */
function chatOfRouter(router) {
  const relay = channelOriginForSchedule(router, (id) => sessions.get(id));
  return {
    imessageOrigin: router.imessageOrigin ? { ...router.imessageOrigin } : null,
    imessageDeliverFinal: Boolean(router.imessageOrigin),
    teamsOrigin: router.teamsOrigin ? { ...router.teamsOrigin } : null,
    teamsDeliverFinal: Boolean(router.teamsOrigin),
    tiktokOrigin: router.tiktokOrigin ? { ...router.tiktokOrigin } : null,
    tiktokDeliverFinal: Boolean(router.tiktokOrigin),
    instagramOrigin: router.instagramOrigin ? { ...router.instagramOrigin } : null,
    instagramDeliverFinal: Boolean(router.instagramOrigin),
    relayPlatform: router.teamsOrigin
      ? "teams"
      : router.imessageOrigin
        ? "imessage"
        : router.tiktokOrigin
          ? "tiktok"
          : router.instagramOrigin
            ? "instagram"
            : router.relayPlatform || "",
    relayOrigin: relay.kind ? relay : null,
  };
}

/**
 * New thread for a router's mention. Does not take focus.
 * The prompt is a normal @agent. The role stays thread so the router
 * can find its threads and a thread cannot start another one. This is not
 * a subagent. It answers the person itself, on the model of its mention.
 * @param {string} routerSid
 * @param {Session} router
 * @param {string} text
 * @param {import("./subagent-rules.js").PromptSender|null} [from] who sent the
 *   mention. A newer one may already be on the router.
 * @param {ReturnType<typeof mentionSpec>} spec what that mention runs on
 */
async function createThreadSession(routerSid, router, text, from, spec) {
  const guest = from ? from.guest : router.guestCaller || null;
  const workspace = sessionWorkspace(router);
  const email = router.email;
  const fromVoiceRouter = isVoiceRouter(router);
  const command = router.modelLock || "agent";
  const choice = choiceFromSpec(spec);
  // The command, or the model and level that were picked instead of it.
  const modelLock =
    choice && (fromVoiceRouter || choice.model !== choiceFromSpec(specForModelLock(command))?.model)
      ? choiceToLock(choice)
      : command;
  const agent = await createPersonalAgent({
    model: spec,
    ...(modelLock === command ? { fallbackModel: copyModelSpec(GUEST_HAIKU_SPEC) } : {}),
  });
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `pa-${Date.now().toString(36)}`;
  const starter = resolveChatStarter({
    workspace,
    email,
    // A group's router can have a guest's name, so the owner's own thread there
    // says who wrote it. The chat list shows the group in its place.
    starter: inGroup(router) ? from?.name || jypeGivenName(YAN_EMAIL) : router.starter,
    guest,
  });
  // The title job writes the real one after the first reply.
  const firstTitle = fallbackChatTitle(titleSeedFromUserMessage(text));
  sessions.set(id, {
    agent,
    email,
    workspace,
    starter,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    uploads: [],
    uploadDirRel: chatUploadDir(email, workspace, id),
    messages: [],
    status: "idle",
    workingLabel: null,
    runPromise: null,
    turnQueue: [],
    ...chatOfRouter(router),
    guestCaller: guest,
    // JYPE threads stay in the JYPE list.
    ephemeralPinned: workspace === "jype" && !fromVoiceRouter,
    role: "thread",
    routerSessionId: routerSid,
    modelLock,
    cursorAgentId: agent?.agentId || "",
    ...(router.historyRoot ? { historyRoot: router.historyRoot } : {}),
    threadSessionIds: [],
    voiceHistory: fromVoiceRouter ? "thread" : "",
    voiceKeep: false,
    voiceMode: false,
    listTitle: fromVoiceRouter
      ? withVoiceTitlePrefix(firstTitle)
      : withRoleTitlePrefix("thread", firstTitle, threadTitleChannel(router)),
    forceListTitle: true,
  });
  if (fromVoiceRouter) {
    const created = sessions.get(id);
    if (created) created.voiceModelSpec = spec;
  }
  if (!Array.isArray(router.threadSessionIds)) router.threadSessionIds = [];
  router.threadSessionIds.push(id);
  await persistSessionHistory(routerSid, router);
  return id;
}

/**
 * Hand the original mention to a thread. Not a mail, and not a rewritten task.
 * @param {string} fromSid
 * @param {string} targetSid
 * @param {string} bubble
 * @param {string} from who sent it, as TurnOpts.sender
 * @param {string} person the same, by the name their use counts under
 * @param {import("./brain-extraction.js").Speaker|null} speaker the same, as TurnOpts.speaker
 * @param {import("./subagent-rules.js").PromptSender|null} who the same, for what they may do
 * @param {ReturnType<typeof mentionSpec>} spec what the mention runs on. A
 *   thread on another model never gets it, whoever picked that thread
 * @param {import("./chat-models.js").AppTurn|null} app the message, when it came from the app
 * @param {string} [note] a line of the server's for the thread
 */
async function deliverMentionForward(fromSid, targetSid, bubble, from, person, speaker, who, spec, app, note = "") {
  /** @type {MentionCharge|null} */
  let charge = null;
  try {
    const sender = sessions.get(fromSid);
    if (!sender) return { ok: false, error: "sender session not found" };
    const body = String(bubble || "").trim();
    if (!body) return { ok: false, error: "text required" };
    const targetId = sanitizeSessionId(targetSid);
    if (!targetId) return { ok: false, error: "invalid session id" };
    if (isSubagentId(targetId)) return { ok: false, error: "that is a subagent. Write to one of yours with message_subagent" };
    const workspace = sessionWorkspace(sender);
    const target = await hydrateAgentSession(targetId, sender.email, { workspace });
    if (!target) return { ok: false, error: "target session not found" };
    if (!runsOnMentionModel(target, spec)) return { ok: false, error: "that thread is on another model" };
    const elsewhere = mayRedirect(fromSid, sender, target, who, spec);
    if (
      !elsewhere &&
      (target.role !== "thread" ||
        String(target.routerSessionId) !== String(fromSid))
    ) {
      return { ok: false, error: "not a thread on this chat" };
    }
    if (elsewhere && replyChat(target) !== replyChat(sender)) {
      const running = target.status === "running";
      const name = replyChatName(target);
      let steered = false;
      // Stopped first, so the old turn ends with the chat it was working for.
      if (running) {
        target.interrupting = true;
        try {
          steered = await endTurnForMessage(target);
        } finally {
          target.interrupting = false;
        }
      }
      await moveThreadToChat(targetId, target, sender, who);
      note = [redirectNote({ name: who?.name || "The person", from: name, running, steered }), note].filter(Boolean).join("\n\n");
    }
    if (sender.mentionPostsToChannel === false) {
      target.teamsDeliverFinal = false;
      target.imessageDeliverFinal = false;
      target.tiktokDeliverFinal = false;
      target.instagramDeliverFinal = false;
    } else {
      armThreadDelivery(target);
    }
    if (sender.voiceHistory === "router" || sender.voiceHistory === "transcript") {
      target.voiceHistory = target.voiceHistory || "thread";
      target.voiceMode = false;
      target.teamsDeliverFinal = false;
      target.imessageDeliverFinal = false;
      target.tiktokDeliverFinal = false;
      target.instagramDeliverFinal = false;
      const choice = sender.pendingVoiceChoice || null;
      if (choice) {
        target.voiceModelSpec = specForChoice(choice);
        // Saved with the chat, and what the selector shows when it is opened there.
        target.modelChoices = { ...target.modelChoices, [target.email]: choice };
      } else if (!target.voiceModelSpec) {
        target.voiceModelSpec = copyModelSpec(VOICE_LIVE_MODEL_SPEC);
      }
    }
    const interrupt = elsewhere
      ? target.status === "running"
      : agentMailInterrupts(
          { role: "router", sessionId: fromSid },
          {
            role: "thread",
            routerSessionId: target.routerSessionId,
            status: target.status,
          }
        );
    // An app message keeps its sender, model and charge in the thread it goes to.
    if (app) app.handedOff = true;
    charge = sender.pendingCharge || null;
    if (charge) charge.handedOff = true;
    const sent = await messageAgent(
      targetId,
      elsewhere ? target.email : sender.email,
      body,
      [],
      {
        client: target.teamsOrigin
          ? "teams"
          : target.tiktokOrigin
            ? "tiktok"
            : target.instagramOrigin
              ? "instagram"
              : target.imessageOrigin
                ? "imessage"
                : "voice",
        workspace: elsewhere ? sessionWorkspace(target) : workspace,
      },
      interrupt,
      {
        mentionForward: true,
        ...(note ? { note } : {}),
        sender: from,
        speaker,
        person,
        ...(who ? { from: who } : {}),
        ...(app ? { appTurn: app } : {}),
        ...(charge ? { charges: [charge] } : {}),
      }
    );
    if (sender.pendingApp === app) sender.pendingApp = null;
    if (sender.pendingCharge === charge) sender.pendingCharge = null;
    return sent;
  } catch (err) {
    for (const paid of [app, charge]) {
      if (!paid) continue;
      paid.handedOff = false;
      if (paid.routerDone) await settleCharge(paid, { answered: false });
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** History line after a voice router hands the clip to a thread. */
export const VOICE_ROUTER_ROUTE_REPLY = "Sent the message to a thread";

/**
 * Spoken clips use the same route as a Teams or iMessage mention.
 * A related follow-up messages the thread now, including while it is
 * still running. A different topic starts another thread now.
 */
export const VOICE_ROUTER_ROUTE_NOTE =
  "This is a spoken recording. Do not answer it. Route it now, the same way as a mention, even when another thread is still running.";

/**
 * Teams and iMessage routers say they sent the mention on.
 * A voice router stores that same line instead of answering the clip.
 * @param {Session|null|undefined} session
 * @returns {string}
 */
export function rememberVoiceRouterRoute(session) {
  const voice = String(session?.voiceHistory || "");
  if (!session || session.role !== "router") return "";
  if (voice !== "router" && voice !== "transcript") return "";
  session.voiceRouteReply = VOICE_ROUTER_ROUTE_REPLY;
  return session.voiceRouteReply;
}

/**
 * Replace a normal answer on the voice router with the route line.
 * Does not add a user message.
 * @param {Session|null|undefined} session
 * @returns {boolean} true when the transcript changed
 */
export function applyVoiceRouterHistoryReply(session) {
  const line = String(session?.voiceRouteReply || "").trim();
  if (!line || session?.role !== "router") return false;
  const voice = String(session.voiceHistory || "");
  if (voice !== "router" && voice !== "transcript") return false;
  if (!Array.isArray(session.messages)) session.messages = [];
  const last = session.messages[session.messages.length - 1];
  if (last && last.role === "assistant") {
    if (String(last.content || "").trim() === line && !(last.widgets || []).length) {
      return false;
    }
    last.content = line;
    delete last.widgets;
    last.endOfTurn = true;
    return true;
  }
  session.messages.push(stampMessage("assistant", line, undefined, { endOfTurn: true }));
  return true;
}

/**
 * First start_thread or message_agent in this mention wins.
 * The model text is ignored. The server sends the stashed mention.
 * @param {string} sid
 * @param {Session} session
 * @param {{ create?: boolean, targetId?: string, unsure?: boolean }} choice unsure: it is
 *   about work this person has in another chat, and the router cannot tell which
 */
function routeMention(sid, session, choice) {
  // The router's own turn can end first, and the thread is not running yet.
  return holdingRestart((hold) => {
    hold();
    return routeMentionNow(sid, session, choice);
  });
}

/** @type {typeof routeMention} */
async function routeMentionNow(sid, session, choice) {
  if (session.role !== "router") return "only a router can route a mention";
  const mention = String(session.pendingMention || "").trim();
  if (!mention) return "no mention to route";
  if (session.mentionRouted) return "already routed";
  session.mentionRouted = true;
  const forward = String(session.pendingForward || mention).trim() || mention;
  const from = session.pendingSender || "";
  const person = session.pendingPerson || "";
  const speaker = session.pendingSpeaker || null;
  const who = session.pendingFrom || null;
  const app = session.pendingApp || null;
  const spec = mentionSpec(session);
  let create = choice.create === true;
  if (!create) {
    const targetId = sanitizeSessionId(choice.targetId || "");
    const workspace = sessionWorkspace(session);
    const target = targetId
      ? await hydrateAgentSession(targetId, session.email, { workspace }).catch((err) => {
          console.error("[personal-agent] mention target", targetId, err instanceof Error ? err.message : err);
          // Nothing can say which model it is on.
          create = true;
          return null;
        })
      : null;
    const owned =
      target &&
      target.role === "thread" &&
      String(target.routerSessionId) === String(sid);
    // The router picked this thread, but it is on another model or too old. Start another.
    if (target && (!runsOnMentionModel(target, spec) || (owned && !threadWorkIsRecent(target)))) create = true;
  }
  try {
    if (create) {
      const notes = [choice.unsure === true ? UNSURE_NOTE : "", await earlierWork(sid, session, who, spec)];
      const threadId = await createThreadSession(sid, session, mention, who, spec);
      const sent = await deliverMentionForward(
        sid,
        threadId,
        withVoiceRecordingNote(mention, forward),
        from,
        person,
        speaker,
        who,
        spec,
        app,
        notes.filter(Boolean).join("\n\n")
      );
      if (!sent || sent.ok === false) {
        session.mentionRouted = false;
        return String(sent?.error || "forward failed");
      }
      rememberVoiceRouterRoute(session);
      return threadId;
    }
    const note = await earlierWork(sid, session, who, spec, true);
    const sent = await deliverMentionForward(sid, choice.targetId || "", forward, from, person, speaker, who, spec, app, note);
    if (!sent || sent.ok === false) {
      session.mentionRouted = false;
      return String(sent?.error || "forward failed");
    }
    rememberVoiceRouterRoute(session);
    return "forwarded";
  } catch (err) {
    session.mentionRouted = false;
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * The router did not hand this mention to a thread. Teams would stay quiet.
 * @param {Session|null|undefined} session
 */
export function routerMentionUnrouted(session) {
  if (!session || session.role !== "router") return false;
  if (session.mentionRouted) return false;
  return Boolean(String(session.pendingMention || "").trim());
}

/**
 * Start a thread when the model finished, errored, or was cancelled
 * without start_thread or message_agent. A newer mention has to call
 * this before it replaces pendingMention, or the older one is dropped.
 * @param {string} sid
 * @param {Session} session
 */
async function ensureMentionRouted(sid, session) {
  if (!routerMentionUnrouted(session)) return "";
  console.warn("[personal-agent] router missed the route, starting a thread");
  try {
    const result = await routeMention(sid, session, { create: true });
    if (session.mentionRouted !== true) {
      console.error("[personal-agent] mention left unrouted", result);
    }
    return String(result || "");
  } catch (err) {
    console.error("[personal-agent] mention route", err);
    return "";
  }
}

/**
 * @param {string} sid
 * @param {Session} session
 */
function agentMailTools(sid, session) {
  const router = session.role === "router";
  return {
    message_agent: {
      description: router
        ? "Hand this mention to a thread that already has this job, from one of the lists in the prompt. Pass its sessionId. A thread on another model cannot get it, and the server then starts a new thread. A thread that is still working is stopped and given the mention. The server sends the original message."
        : "Mail another thread. Pass sessionId and text. With now true, it stops a thread that is still working and hands it the message at once.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          text: { type: "string" },
          now: { type: "boolean", description: "Only for mail from a thread. True when the person wants running work of theirs stopped or changed right away." },
        },
        required: router ? ["sessionId"] : ["sessionId", "text"],
      },
      async execute({ sessionId, text, now }) {
        try {
          if (router) return await routeMention(sid, session, { targetId: sessionId });
          const result = await deliverAgentMail(sid, sessionId, text, now === true);
          if (!result || result.ok === false) {
            return String(result?.error || "mail failed");
          }
          // With only subagents left, the thread reads it now.
          const waits = result.queued && !onlySubagentsLeft(sessions.get(sanitizeSessionId(sessionId)));
          return waits ? MAIL_WAITS : "mailed";
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
    list_agent_threads: {
      description:
        "List threads you can mail in this workspace. Includes threads hidden from the chat list.",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        try {
          const rows = await collectMailRows(session);
          const threads = rows.map((row) => ({
            sessionId: row.sessionId,
            title: row.title || "Chat",
          }));
          return JSON.stringify({ threads });
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
    start_thread: {
      description:
        "Open one new thread for this mention, on the model the mention asked for. The server sends the original message.",
      inputSchema: {
        type: "object",
        properties: {
          unsure: {
            type: "boolean",
            description:
              "True only when the mention is about work this person started from another chat and you cannot tell which. The thread then asks.",
          },
        },
      },
      async execute({ unsure } = {}) {
        return routeMention(sid, session, { create: true, unsure: unsure === true });
      },
    },
  };
}

/**
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} [turn] the turn that gets them. A session outlives its
 *   sender, so a tool for one person's turns reads this and not the session.
 */
function sessionCustomTools(sid, session, turn) {
  const mail = agentMailTools(sid, session);
  // Only a router has a mention to hand over. Everyone else uses run_subagent.
  if (session.role !== "router") {
    delete mail.start_thread;
  }
  if (session.role === "router") {
    // The prompt lists the threads it may use. This one names those of every model.
    delete mail.list_agent_threads;
    if (isVoiceRouter(session)) {
      mail.start_thread = { ...mail.start_thread, inputSchema: { type: "object", properties: {} } };
    }
    return mail;
  }
  // The same for a thread and its subagents, whoever asked.
  const workTools = {
    ...subagentTools(sid, session, turn),
    ...mail,
    ...futureAgentTools(sid, session),
    ...usageCreditTools({ sender: turn?.sender, turn }),
    ...(session.origin === "write" || (isSubagentId(sid) && session.writePage) ? writeCanvasTools(sid, session) : {}),
    ...browserCustomTools(),
  };
  // The rest is about a thread's own row in the list and its own screen.
  if (isSubagentId(sid)) {
    return { ...subagentUpdateTool(sid, session, turn), ...workTools };
  }
  return {
    ...sendChatMessageTool(sid, session, turn),
    ...workTools,
    ...openHomePageTool(sid, session),
    ...hideChatSoonTool(sid, session),
    ...(session.voiceHistory === "thread" ? keepVoiceChatTool(sid, session) : {}),
    ...(session.voiceHistory === "thread" ? voiceCardTool(sid, session) : {}),
    ...setChatListTool(sid, session),
    ...(session.origin === "write" ? hideChatTool(sid, session) : {}),
  };
}

/**
 * A subagent has its own chat and no other. The description stays the same,
 * because the tools server has one for each name, see rememberToolSchemas.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} [turn]
 */
function subagentUpdateTool(sid, session, turn) {
  const { send_chat_message: post } = sendChatMessageTool(sid, session, turn);
  return { send_chat_message: { ...post, execute: (input = {}) => post.execute({ ...input, to: "chat" }) } };
}

/**
 * How a thread starts its subagents and looks after them.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} [turn]
 */
function subagentTools(sid, session, turn) {
  const specs = subagentToolSpecs(SCHEDULE_MODELS, SCHEDULE_EFFORTS);
  // A newer message can take this turn's place while its helpers still call these.
  const asked = turnWork(session);
  /** A stopped subagent keeps its chat, so a call that was on its way can still come. */
  const stopped = () => isSubagentId(sid) && asked.status === "cancelled";
  /** @param {(task: import("./subagents.js").SubagentTask, input: any) => any} run */
  const onTask = (run) => async (input = {}) => {
    const task = latestTask(String(input.taskId || "").trim());
    if (task?.parentId !== sid) return "no subagent of yours has that taskId. subagent_status without one lists them.";
    return run(task, input);
  };
  const tools = {
    run_subagent: async ({ task, title, model, effort } = {}) => {
      if (sessions.get(sid) !== session) return "session gone";
      if (stopped()) return "not started. You were stopped.";
      const text = String(task || "").trim();
      if (!text) return "not started. task is empty.";
      const own = choiceFromSpec(turn?.model) || choiceFromSpec(guestTurnModelSpec(session, false));
      const choice = scheduleChoice({ model, effort }, own || undefined) || own;
      const id = await startSubagent(sid, session, turn, asked, { text, title: oneLine(title, 80), choice });
      return JSON.stringify({ taskId: id, sessionId: id });
    },
    subagent_status: async (input = {}) => {
      if (input.taskId) return onTask((task) => subagentReport(task, session, turn))(input);
      const ids = new Set(subagentTasks((task) => task.parentId === sid).map((task) => task.childId));
      const all = [...ids].map(latestTask);
      // Every one at work, however many, and the newest of the rest.
      const recent = new Set(all.slice(-20));
      const rows = all.filter((task) => task.status === "running" || recent.has(task));
      return JSON.stringify({ subagents: rows.map((task) => ({ taskId: task.childId, title: task.title, status: task.status })) });
    },
    message_subagent: onTask(async (task, { text }) => {
      const said = String(text || "").trim();
      if (!said) return "ignored empty";
      if (stopped()) return "not sent. You were stopped.";
      return messageSubagent(sid, session, turn, asked, task, said);
    }),
    stop_subagent: onTask(async (task) => ((await cancelSubagent(task.childId, { told: true, wake: !turnOwes(session, turn, task) })) ? "stopped" : `it had already ended: ${task.status}`)),
  };
  return Object.fromEntries(Object.entries(specs).map(([name, spec]) => [name, { ...spec, execute: tools[name] }]));
}

/**
 * The whole report of a finished one counts as read, so it causes no wake. When
 * a chat waits for the reply, only a turn that sends that reply can read it so.
 * @param {import("./subagents.js").SubagentTask} task
 * @param {Session} session
 * @param {TurnOpts} [turn]
 */
async function subagentReport(task, session, turn) {
  noteSharedWork(session, task);
  if (task.status === "running") {
    const child = sessions.get(task.childId);
    return JSON.stringify({
      taskId: task.childId,
      title: task.title,
      status: "running",
      startedAt: task.startedAt,
      doing: (child && shownWorkingLabel(child)) || WORKING_LABEL_DEFAULT,
      updates: child ? saidSince(child, task.startedAt).slice(-10) : [],
    });
  }
  const wakes = task.owed && task.chat === replyChat(session) && !turnOwes(session, turn, task);
  if (task.delivery === "pending" && !wakes) changeSubagentTasks([task], { delivery: "acknowledged" });
  return JSON.stringify({
    taskId: task.childId,
    title: task.title,
    status: task.status,
    report: await wholeReport(task),
    // The thread did not see what was typed there.
    ...(task.typed?.length ? { wrote: task.typed.map(({ from, text }) => ({ who: senderLabel(from), text })) } : {}),
  });
}

/** Who this chat's turn is for. @param {Session} session @param {TurnWork} [work] */
function turnSender(session, work = turnWork(session)) {
  return work.sender || promptSender({ email: session.email, guestCaller: session.guestCaller, channel: sessionHasChannel(session) });
}

/**
 * Who asked for what a turn hands out. When someone writes in the middle of
 * Yan's request, that turn works on both. A turn can also go on for a moment
 * after the next one took its place, and then both are part of it.
 * @param {Session} session
 * @param {TurnWork} asked what the turn began with
 */
function askersOf(session, asked) {
  const sender = turnSender(session, asked);
  const first = asked.ownerWork ? withWriter(sender, YAN) : sender;
  return withWriter(first, turnSender(session));
}

/** An older record has only the start. All of it is in the subagent's chat. @param {import("./subagents.js").SubagentTask} task */
async function wholeReport(task) {
  const short = task.result || "";
  if (!task.cut) return short;
  const child = await hydrateAgentSession(task.childId, task.email, { workspace: task.workspace, root: task.root }).catch(() => null);
  const start = short.slice(0, 500);
  const rows = child?.messages || [];
  return rows.findLast((m) => m.role === "assistant" && String(m.content || "").trim().startsWith(start))?.content || `${short}\n[cut. The rest is in its chat]`;
}

/**
 * Who a piece of work is for: whoever the turn that hands it out is for.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts|undefined} turn
 * @param {TurnWork} asked
 */
function workFor(sid, session, turn, asked) {
  const kind = channelProgressKind(turn);
  const sender = askersOf(session, asked);
  return {
    parentId: sid,
    email: session.email,
    workspace: chatFileWorkspace(session.workspace),
    sender,
    guest: sender.guest || session.guestCaller || null,
    ownerWork: asked.ownerWork && sender.operator,
    person: usagePerson(session),
    kind: usageKind(session, turn),
    place: originKind(session) || session.place || "",
    chat: originKind(session) ? replyChat(session) : "",
    owed: Boolean(kind),
    since: (kind && (turn?.work?.since || turn?.channelWatchSince)) || 0,
    model: turn?.model ? modelSelection(turn.model) : null,
    ...((kind === "tiktok" || kind === "instagram") && (turn?.scheduledKickoff || turn?.work?.serverSends) ? { serverSends: true } : {}),
    ...(session.historyRoot ? { root: session.historyRoot } : {}),
  };
}

/**
 * A subagent is a chat of its own that no list shows. Its turn goes on beside
 * the parent's.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts|undefined} turn
 * @param {{ text: string, title: string, choice: import("./chat-models.js").ModelChoice|null }} what
 */
async function startSubagent(sid, session, turn, asked, { text, title, choice }) {
  const id = newSubagentId();
  const work = workFor(sid, session, turn, asked);
  const now = Date.now();
  /** @type {Session} */
  const child = {
    agent: null,
    email: session.email,
    workspace: work.workspace,
    person: work.person,
    starter: session.starter || "",
    createdAt: now,
    lastUsedAt: now,
    uploads: [],
    uploadDirRel: chatUploadDir(session.email, work.workspace, id),
    messages: [],
    status: "idle",
    workingLabel: null,
    runPromise: null,
    turnQueue: [],
    guestCaller: work.guest,
    modelLock: choice ? choiceToLock(choice) : session.modelLock || "",
    parentSessionId: sid,
    parentTitle: session.listTitle || "",
    place: work.place,
    ...(session.writePage ? { writePage: session.writePage, writeBatch: session.writeBatch } : {}),
    listTitle: title || fallbackChatTitle(text),
    forceListTitle: true,
    ...(session.historyRoot ? { historyRoot: session.historyRoot } : {}),
  };
  sessions.set(id, child);
  giveWork(id, child, session, addSubagentTask({ ...work, childId: id, title: child.listTitle }), text);
  child.parentTitle = await mailSenderTitle(session, sid);
  return id;
}

/**
 * Put the task in the subagent's chat and start its turn.
 * @param {string} id
 * @param {Session} child
 * @param {Session} parent
 * @param {import("./subagents.js").SubagentTask} task
 * @param {string} text
 */
function giveWork(id, child, parent, task, text) {
  child.guestCaller = task.guest || child.guestCaller || null;
  child.messages.push(stampMessage("user", text, null, { mailFrom: task.parentId, from: senderRecord(task.sender, { via: "mail", agent: true }) }));
  runTask(id, child, task, text, taskNote(task, parent));
}

/** @param {import("./subagents.js").SubagentTask} task @param {Session} parent */
function taskNote(task, parent) {
  return subagentTaskNote({ sender: task.sender, rows: parent.messages || [], chat: senderChat(parent) });
}

/** @param {string} id @param {Session} child @param {import("./subagents.js").SubagentTask} task @param {string} text @param {string} note */
function runTask(id, child, task, text, note) {
  const claim = randomUUID();
  Object.assign(child, { status: "running", workingLabel: WORKING_LABEL_DEFAULT, claim });
  persistSessionHistory(id, child);
  notifyAgentClients(child, child.email, { source: "agent", sessionId: id, status: "running", workingLabel: WORKING_LABEL_DEFAULT });
  child.starting = acceptMessage(id, child.email, text, [], { client: "agent", workspace: child.workspace }, false, {
    claim,
    note,
    reuseLastUser: true,
    mail: { fromSessionId: task.parentId },
    from: task.sender,
    person: task.person,
    work: { ownerWork: task.ownerWork },
  }).catch((err) => {
    if (child.claim !== claim) return;
    console.error("[personal-agent] subagent", id, err);
    child.lastResult = { content: `It could not start: ${err instanceof Error ? err.message : err}` };
    // A message that waits behind it needs the task too.
    child.replayUiTranscript = true;
    afterTurn(id, child, "error");
  });
}

/**
 * More words from the parent. One that is done starts again, with all it knows.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts|undefined} turn
 * @param {import("./subagents.js").SubagentTask} task
 * @param {string} text
 */
async function messageSubagent(sid, session, turn, asked, task, text) {
  const id = task.childId;
  const running = task.status === "running";
  const child = await hydrateAgentSession(id, task.email, { workspace: task.workspace, root: task.root });
  if (!child) return "that subagent's chat is gone. Start a new one.";
  const stopped = "not sent. It was stopped before it could read this.";
  if (running && task.status === "cancelled") return stopped;
  const work = { ...workFor(sid, session, turn, asked), childId: id, title: task.title };
  if (latestTask(id)?.status !== "running") {
    const live = child.status === "running";
    const next = addWork(id, child, work, live);
    if (!live) {
      giveWork(id, child, session, next, text);
      return "it is at work again. You are woken when it ends.";
    }
  }
  const now = latestTask(id);
  noteWriterOf(now, work.sender);
  // Until its task is with the model there is no step to read this after.
  await child.starting;
  const sent = await acceptMessage(id, child.email, text, [], { client: "agent", workspace: child.workspace }, true, {
    adds: true,
    /** The last look before its turn starts. That turn needs a record, or nobody sees it. */
    begin: () => {
      if (now.status === "completed" || now.status === "failed") addWork(id, child, work, false);
      return now.status !== "cancelled";
    },
    note: "This is from the thread that started you, about the task you are on. Go on with that task with this in mind. It takes away nothing you were told before, unless it says so.",
    mail: { fromSessionId: sid },
    from: work.sender,
    person: work.person,
    work: { ownerWork: work.ownerWork },
  });
  return sent.ok === false ? stopped : "sent. It reads this after the step it is on.";
}

/**
 * Who asked for what this chat's turn does. For a subagent that is on the record
 * of its work, and the record hears of everyone who writes to it. One that had
 * ended and is woken by a subagent under it has a new record, see reopenAbove.
 * @param {Session} session
 * @returns {TurnWork}
 */
function turnWork(session) {
  const id = String(session.sid || "");
  const task = !isSubagentId(id) ? undefined : session.workId === undefined ? latestTask(id) : subagentTask(session.workId);
  return task || { sender: session.promptSender, ownerWork: session.ownerWork === true };
}

/**
 * Someone wrote to this work, see noteWriter. A turn that is at work on it now
 * hears so too, in what other processes read of it.
 * @param {import("./subagents.js").SubagentTask} task
 * @param {import("./subagent-rules.js").PromptSender} writer
 */
function noteWriterOf(task, writer) {
  for (const row of noteWriter(task, writer)) {
    const child = sessions.get(row.childId);
    if (child && subagentTask(child.workId || "") === row) saveAskers(child);
  }
}

/**
 * The turn has read what someone else wrote, so it is no longer Yan's alone.
 * Only the password vault goes by it, also for what the turn starts or schedules.
 * @param {Session} session
 * @param {import("./subagents.js").SubagentTask} task whose report it read
 */
function noteSharedWork(session, task) {
  const { sender } = turnWork(session);
  const others = [task.sender, ...(task.sender?.alongside || []), ...(task.typed || []).map(({ from }) => senderFromRecord(from))];
  if (!sender?.operator || sender.shared || (!task.sender?.shared && others.every((one) => one?.operator))) return;
  // The tools and the work of this turn hold the same object.
  sender.shared = true;
  if (!session.cursorAgentId) return;
  saveVaultAccess(session.cursorAgentId, turnMayUseVault(session), askersText(senderRecord(sender)));
  void noteTurn({ thread: session.cursorAgentId, person: usagePerson(session), ...askerNote(session) });
}

/** For the password vault and the Agent tool's helpers, which read it outside this process. @param {Session} child */
function saveAskers(child) {
  if (!child.cursorAgentId || !turnWork(child).sender) return;
  saveVaultAccess(child.cursorAgentId, turnMayUseVault(child), askersText(senderRecord(turnWork(child).sender)));
  saveSubagentLimits(child.cursorAgentId, limitsNow(child));
  void noteTurn({ thread: child.cursorAgentId, person: usagePerson(child), ...askerNote(child) });
}

/** What a delegate's shell is told apart by later, see askerOfThread. A router asks for nothing itself. @param {Session} session */
function askerNote(session) {
  if (session.role === "router") return {};
  const sender = turnSender(session);
  // A delegate can go on long after this turn, so what others wrote here before counts for it.
  const shared = sender.shared || (session.messages || []).some((row) => isMessageRow(row) && !messageSender(row, senderChat(session))?.owner);
  return { asker: senderRecord({ ...sender, shared }), chat: { id: session.sid, email: session.email, workspace: sessionWorkspace(session) } };
}

/** @param {Session} child */
function limitsNow(child) {
  const { sender, ownerWork } = turnWork(child);
  return subagentLimitText({ sender, limits: senderLimitLines(child, sender, child.email), ownerWork });
}

/**
 * New work for a subagent. When it is still at work on something else, such as
 * the report of one of its own, the new work goes on in the same run, and
 * whoever that is for is part of it.
 * @param {string} id
 * @param {Session} child
 * @param {Parameters<typeof addSubagentTask>[0]} work
 * @param {boolean} live a turn of it is running
 */
function addWork(id, child, work, live) {
  const now = live && subagentTask(child.workId || "")?.status !== "cancelled" ? turnWork(child).sender : null;
  const task = addSubagentTask(work);
  if (now) noteWriterOf(task, now);
  return task;
}

/**
 * A person wrote to a subagent. One that is done is at work again, and its
 * answer wakes the parent as that person.
 * No chat waits for a reply to it.
 * @param {string} id
 * @param {Session} child
 * @param {{ sentBy: import("./subagent-rules.js").PromptSender, from: import("./message-sender.js").MessageSender, text: string, person: string, model?: ModelSelection, live: boolean }} message
 *   model: what this person picked for it. live: a turn was running when it came
 */
function noteTypedToSubagent(id, child, { sentBy, from, text, person, model, live }) {
  const task = latestTask(id);
  const typed = { from, text };
  if (task?.status === "running") {
    noteWriterOf(task, sentBy);
    changeSubagentTasks([task], { typed: [...(task.typed || []), typed] });
    return;
  }
  const parentId = child.parentSessionId || task?.parentId || "";
  if (!parentId) return;
  const next = addWork(id, child, {
    childId: id,
    parentId,
    email: child.email,
    workspace: chatFileWorkspace(child.workspace),
    title: child.listTitle || task?.title || "Subagent",
    sender: sentBy,
    // The thread goes on as before for the same person. Someone else gets what they picked.
    model: (task && samePerson(task.sender, sentBy) && task.model) || (model ? modelSelection(model) : null),
    guest: sentBy.guest || child.guestCaller || null,
    ownerWork: startsOwnerWork(from),
    person,
    kind: task?.kind || "personal-chat",
    place: child.place || "",
    chat: "",
    owed: false,
    typed: [typed],
    ...(child.historyRoot ? { root: child.historyRoot } : {}),
  }, live);
  // Its parent can read this report before it is woken for it.
  noteWriterOf(next, sentBy);
  for (const row of [next, ...reopenAbove(next, model)]) {
    const parent = sessions.get(row.parentId);
    if (parent) notifyAgentClients(parent, parent.email, { source: "agent", sessionId: row.parentId, status: "running" });
  }
}

/**
 * A subagent is at work while anything under it is. When one that had ended has
 * work under it again, it goes back to work too, up to the thread at the top. So
 * its box shows it, a stop reaches it, and its next report wakes the one above.
 * @param {import("./subagents.js").SubagentTask} task
 * @param {ModelSelection} [picked] what that person picked. The thread at the top wakes on it, as it
 *   does for a message to a subagent of its own.
 * @returns {import("./subagents.js").SubagentTask[]} the new work, from the bottom up
 */
function reopenAbove(task, picked) {
  const opened = [];
  for (let row = task; isSubagentId(row.parentId); ) {
    const id = row.parentId;
    const last = latestTask(id);
    if (last?.status === "running") break;
    const chat = sessions.get(id);
    const parentId = chat?.parentSessionId || last?.parentId || "";
    if (!parentId) break;
    const { email, workspace, sender, guest, ownerWork, person, kind, place, root } = task;
    row = addSubagentTask({
      childId: id,
      parentId,
      email,
      workspace,
      title: chat?.listTitle || last?.title || "Subagent",
      sender: { ...sender },
      guest,
      ownerWork,
      person,
      kind,
      place,
      chat: "",
      owed: false,
      model: (last && samePerson(last.sender, sender) && last.model) || (picked ? modelSelection(picked) : null),
      under: true,
      ...(root ? { root } : {}),
    });
    opened.push(row);
  }
  // Above these, something can be at work already, and this person joins it.
  if (opened.length) for (const one of [task.sender, ...(task.sender.alongside || [])]) noteWriterOf(task, one);
  return opened;
}

/**
 * The subagent is idle. Its work is over once nothing under it is going either.
 * @param {string} id
 * @param {Session} child
 */
function settleSubagent(id, child) {
  if (!isSubagentId(id)) return;
  const task = latestTask(id);
  if (task?.status !== "running" || ownWork(child)) return;
  const said = sentSince(child, task.startedAt);
  if (child.status === "error") {
    const { content, error } = child.lastResult || {};
    const blocked = child.messages.findLast((m) => !isSubagentRow(m))?.blocked;
    endSubagent(task, "failed", [...(said.length ? said : [content]), error && `What went wrong: ${error}`, blocked && blockReport(blocked)].filter(Boolean).join("\n\n"));
  } else endSubagent(task, "completed", child.lastResult?.content || said.pop() || "");
}

/**
 * On disk first. Then the row in the parent chat and its wake, in one step, so
 * no client sees the box go away and the chat go idle in between.
 * @param {import("./subagents.js").SubagentTask} task
 * @param {"completed"|"failed"|"cancelled"} status
 * @param {string} result
 * @param {{ told?: boolean, wakes?: boolean }} [how] told: the parent stopped it, so its model knows.
 *   wakes: it was stopped, and the parent is woken all the same
 */
function endSubagent(task, status, result, { told = false, wakes = false } = {}) {
  const cancelled = status === "cancelled" && !wakes;
  changeSubagentTasks([task], {
    status,
    result,
    endedAt: new Date().toISOString(),
    delivery: cancelled ? "none" : "pending",
    ...(cancelled ? { told } : {}),
  });
  const parent = sessions.get(task.parentId);
  if (parent) return showResult(task, parent);
  void withParent(task, (opened) => showResult(task, opened));
}

const PARENT_RETRY_MS = 15_000;
const PARENT_RETRY_MAX_MS = 10 * 60_000;

/**
 * Do this with the parent, however long its file takes to load.
 * @param {import("./subagents.js").SubagentTask} task
 * @param {(parent: Session) => any} run
 * @param {number} [tries]
 */
async function withParent(task, run, tries = 1) {
  const parent = await openParent(task);
  if (parent) return run(parent);
  if (parent === null) return;
  setTimeout(() => void withParent(task, run, tries + 1), Math.min(parentRetryMs * tries, PARENT_RETRY_MAX_MS)).unref?.();
}

let parentRetryMs = PARENT_RETRY_MS;
/** @param {number|null} ms */
export function setParentRetryForTests(ms) {
  parentRetryMs = ms ?? PARENT_RETRY_MS;
}

/** @param {import("./subagents.js").SubagentTask} task @returns {Promise<Session|null|undefined>} null when it is gone, undefined when it would not load now */
async function openParent(task) {
  try {
    const parent = await hydrateAgentSession(task.parentId, task.email, { workspace: task.workspace, root: task.root });
    if (parent) {
      if (task.root) parent.historyRoot = task.root;
      // The router that started that thread waits for it too.
      if (parent.routerSessionId) await hydrateAgentSession(parent.routerSessionId, parent.email, { workspace: sessionWorkspace(parent), root: task.root });
      return parent;
    }
    // Nobody is left to tell.
    changeSubagentTasks([task], { delivery: "none", told: true, saved: true });
    return null;
  } catch (err) {
    console.error("[personal-agent] subagent's parent", task.parentId, err instanceof Error ? err.message : err);
  }
}

/** @param {import("./subagents.js").SubagentTask} task @param {Session} parent */
function showResult(task, parent) {
  const pid = task.parentId;
  if (!Array.isArray(parent.messages)) parent.messages = [];
  const row = stampMessage("user", resultRowText(task), null, { mailFrom: task.childId, at: task.endedAt });
  row.subagentResults = [{ sessionId: task.childId, title: task.title, status: /** @type {any} */ (task.status) }];
  parent.messages.push(row);
  moveLastToSendTime(parent.messages, row.at);
  void persistSessionHistory(pid, parent, { quiet: parent.status !== "running" }).then(() => changeSubagentTasks([task], { saved: true }));
  if (parent.status === "running") {
    if (nextWake(pid).length) releaseHeldTurn(parent);
    notifyAgentClients(parent, parent.email, { source: "agent", sessionId: pid, status: "running" });
  } else {
    wakeOrRest(pid, parent);
  }
}

/** An idle chat goes on with what its subagents found, or stays idle. @param {string} sid @param {Session} session */
function wakeOrRest(sid, session) {
  if (startWake(sid, session)) return;
  void settleWakeCharges(sid, session);
  if (session.scheduledWaits && !scheduledWorkLeft(sid)) void endScheduledRun(sid, session);
  notifyTurnFinished(session, sid, { status: session.status });
  settleSubagent(sid, session);
}

/** How long to leave a wake that could not start. Grows with each try. */
const WAKE_RETRY_MS = 15_000;

/**
 * Wake an idle chat for its oldest results. A chat that is at work does this
 * when its turn ends, and the messages in its queue go first.
 * @param {string} sid
 * @param {Session} session
 */
function startWake(sid, session) {
  if (session.status === "running" || session.interrupting || queuedTurnCount(session)) return false;
  const tasks = nextWake(sid);
  if (!tasks.length) return false;
  const wait = (session.wakeAt || 0) - Date.now();
  if (wait > 0) {
    setTimeout(() => sessions.get(sid) === session && startWake(sid, session), wait).unref?.();
    return true;
  }
  const id = randomUUID();
  for (const task of tasks) task.tries = (task.tries || 0) + 1;
  changeSubagentTasks(tasks, { delivery: "claimed", wakeId: id });
  // Its own record can be too old to be on file when someone writes further down.
  reopenAbove(tasks[0]);
  Object.assign(session, { status: "running", workingLabel: WORKING_LABEL_DEFAULT, claim: id, lastUsedAt: Date.now() });
  notifyTurnFinished(session, sid, { status: "running" });
  void sendWake(sid, session, tasks, id);
  return true;
}

/**
 * A wake goes on with the turn that started the work: on its model, and for
 * the reply that chat still waits for.
 * @param {Session} session
 * @param {import("./subagents.js").SubagentTask[]} tasks oldest first
 * @param {string} id
 * @returns {ServerWork}
 */
function wakeWork(session, tasks, id) {
  const [first] = tasks;
  const { model, since } = tasks[tasks.length - 1];
  // The thread can have been moved to another chat since.
  const owed = first.owed && originKind(session) !== "" && replyChat(session) === first.chat;
  return {
    wake: id,
    ownerWork: first.ownerWork,
    kind: first.kind,
    owed,
    serverSends: owed && first.serverSends === true,
    since: owed ? since : 0,
    answered: owed && tasks.every((task) => task.answered === true),
    // A subagent has one model, and someone can have picked another since.
    model: isSubagentId(session.sid) ? null : model,
  };
}

/** @param {string} sid @param {Session} session @param {import("./subagents.js").SubagentTask[]} tasks @param {string} id */
async function sendWake(sid, session, tasks, id) {
  const [first] = tasks;
  const key = owedKey(first);
  const charges = [];
  const work = wakeWork(session, tasks, id);
  if (first.owed) {
    for (const row of session.wakeCharges || []) {
      if (row.key !== key) continue;
      // This one had its answer already, whatever this wake does.
      if (row.answered) await settleMentions(row.charges, true);
      else charges.push(...row.charges.splice(0));
    }
  }
  try {
    await acceptMessage(sid, session.email, wakeText(tasks), [], { client: "agent", workspace: session.workspace }, false, {
      claim: id,
      note: wakeNote(tasks, runningSubagents(sid), { nested: isSubagentId(sid) }),
      from: first.sender,
      person: first.person,
      charges,
      work,
    });
  } catch (err) {
    if (charges.length) (session.wakeCharges ||= []).push({ key, charges, answered: work.answered });
    const lost = session.claim !== id || sessions.get(sid) !== session;
    if (!lost) console.error("[personal-agent] wake", sid, err);
    const again = dropWake(session, id, { failed: !lost });
    if (lost) return;
    session.workingLabel = null;
    if (again || !isSubagentId(sid)) return afterTurn(sid, session, "idle");
    // Its last line only said that it waits, and that is no report.
    session.lastResult = { content: "", error: "It could not go on with the reports of its own subagents." };
    afterTurn(sid, session, "error");
  }
}

/**
 * The model did not get these results. They wake the chat again, unless that
 * failed too often.
 * @param {Session} session
 * @param {string} id
 * @param {{ failed?: boolean }} [why] failed: false when a message took its place, or a worker died
 * @returns {boolean} true when it is tried again
 */
function dropWake(session, id, { failed = false } = {}) {
  const tasks = subagentTasks((task) => task.wakeId === id && (task.delivery === "claimed" || task.delivery === "delivered"));
  const [gone, again] = [true, false].map((over) => tasks.filter((task) => (failed && (task.tries || 0) >= MAX_WAKE_TRIES) === over));
  changeSubagentTasks(gone, { delivery: "dropped", told: false, wakeId: "" });
  if (!failed) for (const task of again) task.tries = Math.max(0, (task.tries || 1) - 1);
  changeSubagentTasks(again, { delivery: "pending", wakeId: "" });
  if (failed && again.length) session.wakeAt = Date.now() + WAKE_RETRY_MS * (again[0].tries || 1);
  return again.length > 0;
}

/** After a turn that never started. What waited behind it goes on. @param {string} sid @param {Session} session */
function goOnSoon(sid, session) {
  setImmediate(() => {
    if (sessions.get(sid) === session && session.status !== "running") afterTurn(sid, session, session.status);
  });
}

/** @param {import("./subagent-rules.js").PromptSender|undefined} sender @param {string} chat */
function chargeKey(sender, chat) {
  return JSON.stringify([anyoneKey(sender), chat]);
}

/** Who waits for the reply this work is for, and where. @param {import("./subagents.js").SubagentTask} task */
function owedKey(task) {
  return chargeKey(task.sender, task.chat);
}

/** The same for the reply of a turn. @param {Session} session @param {TurnOpts} [opts] */
function turnKey(session, opts) {
  return chargeKey(opts?.promptSender || session.promptSender, replyChat(session));
}

/** True when this turn sends the reply that this work is for. @param {Session} session @param {TurnOpts|undefined} turn @param {import("./subagents.js").SubagentTask} task */
function turnOwes(session, turn, task) {
  return Boolean(channelProgressKind(turn)) && owedKey(task) === turnKey(session, turn);
}

/** The work under this turn that its reply in the chat app waits for. @param {Session} session @param {TurnOpts} opts */
function owedWork(session, opts) {
  return unsettledSubagents(session.sid).filter((task) => task.owed && !(opts.work?.wake && task.wakeId === opts.work.wake) && turnOwes(session, opts, task));
}

/** Mentions whose subagents all ended without a wake. @param {string} sid @param {Session} session */
async function settleWakeCharges(sid, session) {
  const open = new Set(unsettledSubagents(sid).filter((task) => task.owed).map(owedKey));
  for (const row of session.wakeCharges || []) if (!open.has(row.key)) await settleMentions(row.charges, row.answered === true);
  if (session.wakeCharges) session.wakeCharges = session.wakeCharges.filter((row) => row.charges.length);
}

/**
 * Stop a subagent and what it started. Its chat stays, and it can be given
 * work again. A subagent that waited for this one and nothing else is woken, so
 * its report says what it has.
 * @param {string} id
 * @param {{ told?: boolean, wake?: boolean }} [how] told: its parent asked for this.
 *   wake: false when nobody is left to answer, or the turn that stops it will
 */
async function cancelSubagent(id, { told = false, wake = true } = {}) {
  const task = latestTask(id);
  if (task?.status !== "running") return false;
  const child = sessions.get(id);
  changeSubagentTasks(waitingResults(id), { delivery: "none", told: true });
  const under = runningSubagents(id).map((row) => cancelSubagent(row.childId, { told: true, wake: false }));
  // A chat that waits for the reply gets it from the last wake. Without this
  // one there would be none.
  const others = unsettledSubagents(task.parentId).filter((row) => row !== task);
  const owes = task.owed && !task.answered && !others.some((row) => row.owed && owedKey(row) === owedKey(task));
  const reports = !told && !others.length && isSubagentId(task.parentId) && latestTask(task.parentId)?.status === "running";
  const last = wake && (owes || reports);
  endSubagent(task, "cancelled", child ? sentSince(child, task.startedAt).join("\n\n") : "", { told, wakes: last });
  if (child) await endWork(id, child);
  await Promise.all(under);
  return true;
}

/** End a chat's turn and its queue, and keep the chat. @param {string} sid @param {Session} session */
async function endWork(sid, session) {
  const queue = (session.turnQueue || []).splice(0);
  const stopped = session.runPromise;
  session.stops = (session.stops || 0) + 1;
  session.claim = "";
  session.interrupting = true;
  try {
    await cancelActiveRun(session);
  } finally {
    session.interrupting = false;
  }
  for (const turn of queue) {
    closeOpenTurn(turn.openId);
    await settleAppTurn(turn.app, { answered: false });
    await settleMentions(turn.charges);
  }
  // Someone wrote since, and that is new work.
  if (session.runPromise && session.runPromise !== stopped) return;
  releaseTurnRun(session);
  forgetDelegateWatch(sid);
  if (session.turnQueue?.length) return afterTurn(sid, session, "idle");
  session.status = "idle";
  notifyTurnFinished(session, sid, { status: "idle" });
}

/**
 * After a restart. T3 kept the models going, and recoverChat follows the turns
 * it had. This looks after what no turn has: work that never started, work that
 * ended as the worker died, and results that woke nobody.
 */
async function recoverSubagents() {
  const left = new Map(subagentTasks((task) => Boolean(task.leftIn)).map((task) => [task.childId, task]));
  for (const [id, task] of left) void moveSubagent(id, { email: task.email, workspace: normalizeJypeWorkspace(task.workspace) }, task.leftIn, 2);
  const parents = new Map();
  let done = false;
  for (const task of subagentTasks()) {
    if (task.saved && ["delivered", "acknowledged", "none", "dropped"].includes(task.delivery)) continue;
    await withParent(task, async (parent) => {
      const late = done;
      parents.set(task.parentId, parent);
      try {
        await recoverResult(task, parent);
      } catch (err) {
        console.error("[personal-agent] recover subagent", task.childId, err);
      }
      if (late && parent.status !== "running") wakeOrRest(task.parentId, parent);
    });
  }
  done = true;
  for (const [sid, session] of parents) if (session.status !== "running") wakeOrRest(sid, session);
}

/** @param {import("./subagents.js").SubagentTask} task @param {Session} parent */
async function recoverResult(task, parent) {
  if (scheduledWorkLeft(task.parentId)) Object.assign(parent, { scheduledKickoff: true, scheduledWaits: true });
  if (task.status === "running") return recoverTask(task, parent);
  if (task.delivery === "claimed") dropWake(parent, task.wakeId || "");
  if (task.saved) return;
  const shown = parent.messages.some((m) => isSubagentRow(m) && m.mailFrom === task.childId && m.at === task.endedAt);
  if (shown) changeSubagentTasks([task], { saved: true });
  else showResult(task, parent);
}

/** @param {import("./subagents.js").SubagentTask} task @param {Session} parent @param {{ again?: boolean }} [how] again: its turn is over, and no model had it */
async function recoverTask(task, parent, { again = false } = {}) {
  const id = task.childId;
  const child = await hydrateAgentSession(id, task.email, { workspace: task.workspace, root: task.root });
  if (!child) return endSubagent(task, "failed", "Its chat was lost.");
  if (!again && ownWork(child)) return;
  const last = child.messages.findLast((m) => !isSubagentRow(m));
  // No model got it.
  if (last?.role === "user") return runTask(id, child, task, String(last.content || ""), taskNote(task, parent));
  if (last?.role === "assistant" && (last.blocked || [PA_ERROR_REPLY, CUT_REPLY, QUESTION_REPLY].includes(last.content))) child.status = "error";
  settleSubagent(id, child);
}

/**
 * The turn is over, and the chat goes on with the next message, then with what
 * its subagents found.
 * @param {string} sid
 * @param {Session} session
 * @param {"idle"|"error"} status
 */
function afterTurn(sid, session, status) {
  if (!Array.isArray(session.turnQueue)) session.turnQueue = [];
  if (session.turnQueue.length > 0) {
    const next = session.turnQueue.shift();
    appendPromotedUserMessage(session, next);
    persistSessionHistory(sid, session);
    session.status = "running";
    notifyTurnFinished(session, sid, { status: "running" });
    kickoffTurn(sid, session, next);
    return;
  }
  session.status = status;
  wakeOrRest(sid, session);
}

/**
 * Whether this turn may do more with the password vault than sign in to a site,
 * which every turn may (vault-access.js). The turn has to be Yan's and nobody
 * else's. Someone else's words in the same work close it, and a router only
 * passes a message on.
 * @param {Session} session
 */
export function turnMayUseVault(session) {
  if (session.role === "router") return false;
  const { sender } = turnWork(session);
  if (sender) return sender.operator && !sender.alongside?.length && !sender.shared;
  return !session.guestCaller && canonicalizeEmail(session.email) === YAN_EMAIL;
}

/**
 * A turn of a subagent starts. The prompt was written when the message came in,
 * and someone else can have written to this work since.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function takeWork(sid, session, opts) {
  const task = latestTask(sid);
  session.workId = task?.status === "running" ? task.id : "";
  if (!session.workId) return;
  const wrote = opts.promptSender;
  // It can be from before this work was given.
  if (wrote) noteWriterOf(task, wrote);
  const { sender, ownerWork } = task;
  Object.assign(session, { promptSender: sender, ownerWork });
  // No send saves them, and an older worker can have saved something else.
  if (opts.follow) saveAskers(session);
  if (!wrote || wrote === sender) return;
  opts.promptSender = sender;
  opts.subagentLimits = senderLimitLines(session, sender, opts.normalized);
  if (!opts.promptPlan) return;
  opts.promptPlan.rules = opts.subagentLimits.join("\n");
  opts.promptPlan.live = { ...opts.promptPlan.live, appendix: "" };
}

/** Yan's own request, typed or scheduled. Mail between threads is not one. */
function startsOwnerWork(from) {
  return from?.owner === true && from.via !== "mail";
}

/**
 * A restart forgets who the turn is for. The chat file has it.
 * @param {Session} session
 * @param {ChatMessage} [row] the message it works on. The newest one, if left out.
 */
function restoreSender(session, row = session.messages?.findLast(isMessageRow)) {
  if (session.promptSender || !row?.from) return;
  const run = row.from.via === "schedule" ? session.futureAgentRecord : null;
  session.promptSender = (run ? scheduledRunSender(run, run.email) : senderFromRecord(row.from, session.guestCaller)) || undefined;
  session.ownerWork = startsOwnerWork(row.from) || row.from.duringOwnerWork === true;
}

/** The saved sender of a message that came in during Yan's work says so. */
function midWorkRecord(session, from) {
  return session.ownerWork && !from.owner ? { ...from, duringOwnerWork: true } : from;
}

/**
 * The turn is over. Yan's request is too, unless subagents still work on it.
 * @param {Session} session
 */
function endOwnerWork(session) {
  session.ownerWork = session.ownerWork === true && session.subagentsLeft === true;
}

/**
 * What the server says about senders in this turn's prompt. Written when the
 * turn starts, because a message ahead of it in the queue counts too.
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function senderSection(session, opts) {
  if (!opts.from) return "";
  const rows = [...(session.messages || [])];
  let last = rows.length - 1;
  while (last >= 0 && !opensTurn(rows[last])) last -= 1;
  const earlier = rows.slice(0, Math.max(0, last));
  const chat = senderChat(session);
  const wrote = senderLine(opts.from, { ownerWork: session.ownerWork === true && !opts.from.owner });
  // In a subagent at work, whoever writes joins work that someone asked for before.
  const askers = isSubagentId(session.sid) ? askersText(senderRecord(opts.promptSender)) : "";
  const line = askers && askers !== askersText(opts.from) ? `Who this work is for, saved by the server: ${askers}.\n\n${wrote}` : wrote;
  if (!hasSeveralSenders([...earlier, { role: "user", from: opts.from }], chat)) return line;
  return `${LEDGER_HEAD}\n${whoSaidWhat(earlier, { chat })}\n\n${line}`;
}

/** What messageSender needs to know about a chat for its older rows. */
function senderChat(session) {
  return { email: session.email, workspace: sessionWorkspace(session), channel: sessionHasChannel(session) };
}

/**
 * Names of the custom tools on this session. Tests use this.
 * @param {Session} session
 * @param {TurnOpts} [turn]
 */
export function sessionToolNames(session, turn) {
  return Object.keys(sessionCustomTools("tool-names", session, turn));
}

/**
 * The website bubble tool, for tests.
 * @param {string} sid
 * @param {Session} session
 */
export function sendChatMessageToolForTests(sid, session) {
  return sendChatMessageTool(sid, session).send_chat_message;
}

/**
 * The agent decides that an update exists, and where it goes. Nothing else
 * posts one. Every thread shares this description, so what a thread's own text
 * does belongs in its prompt.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} [turn]
 */
function sendChatMessageTool(sid, session, turn) {
  return {
    send_chat_message: {
      description:
        [
          "Send one progress update now, without ending the turn. Only for a key change or key progress the person would want to know. A short job needs none. Skip routine steps, retries, downloads, and trouble inside your own scripts. Never two for one step, even in different words, and never a line that is already in the chat.",
          "to \"chat\" is the website and the app, which are one thread. to \"origin\" is the iMessage, Teams, TikTok, or Instagram chat this thread was started from, group or not. That chat gets fewer than the website. A thread started on the website or in the app only has \"chat\".",
          "The final reply does not go out this way. In a thread started from one of those chats, it goes out with the send command in your prompt. Do not post a recap of it on the website, or a note that a second send was skipped.",
        ].join(" "),
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description:
              "Markdown bubble text. Widget fences show on the website and in the app only. iMessage, TikTok, and Instagram show plain words, so write it that way when it goes there.",
          },
          to: {
            type: "string",
            enum: ["chat", "origin", "both"],
            description:
              "chat: the website and the app. origin: the chat this thread was started from. both: the two of them.",
          },
        },
        required: ["text", "to"],
      },
      async execute({ text, to }) {
        const raw = String(text || "").trim();
        if (!raw) return "ignored empty";
        if (!sessions.has(sid) || sessions.get(sid) !== session) {
          return "session gone";
        }
        // A thread from before to existed leaves it out.
        const place = String(to || "chat").trim().toLowerCase();
        if (!["chat", "origin", "both"].includes(place)) {
          return 'not sent. to is "chat", "origin", or "both".';
        }
        const parsed = parseAgentReply(raw);
        const content =
          parsed.content || (parsed.widgets.length ? "" : raw);
        if (!content && !parsed.widgets.length) return "ignored empty";
        const kind = originKind(session);
        if (place === "origin" && !kind) {
          return 'not sent. This thread was started on the website or in the app, so there is no other chat. Use "chat".';
        }
        /** @type {string[]} */
        const results = [];
        if (place !== "origin") {
          if (!Array.isArray(session.messages)) session.messages = [];
          const placed = placeWebsiteAssistantBubble(session.messages, content, {
            widgets: parsed.widgets,
            channel: !to && sessionHasChannel(session),
          });
          if (turn?.app && !turn.app.onFallback) turn.app.heard = true;
          if (placed !== "skip") {
            persistSessionHistory(sid, session);
            notifyHomeClients(session.email, "change", {
              source: "agent",
              sessionId: sid,
              status: "running",
            });
          }
          const owed = String(session.channelReplyOwed || "");
          results.push(
            !to && owed && placed !== "skip"
              ? `saved on the website. It was not sent to ${channelName(owed)}. Send it there with the command in your prompt if that chat should see it.`
              : "delivered"
          );
        }
        if (place !== "chat" && kind) {
          results.push(`${channelName(kind)}: ${originUpdateResult(await deliverOriginUpdate(session, kind, content))}`);
        }
        return results.join(". ");
      },
    },
  };
}

/**
 * @param {Session} session
 */
async function cancelActiveRun(session) {
  // Between a turn that stepped aside and the next one, the model still works.
  const run = session.activeRun || session.asideRun;
  session.asideRun = null;
  if (run && typeof run.cancel === "function") {
    try {
      await run.cancel();
    } catch {
      /* already finished */
    }
  }
  if (session.runPromise) {
    await session.runPromise.catch(() => {});
  }
}

/**
 * End the live turn so a new message can go now. With subagents at work the
 * message goes to the running agent, because a cancel ends every one of them
 * before the agent has read what the person wants stopped.
 * @param {Session} session
 * @param {{ adds?: boolean }} [how] adds: it only adds to the work, so no step is cut off
 * @returns {Promise<boolean>} true when the subagents go on
 */
async function endTurnForMessage(session, { adds = false } = {}) {
  session.steering = adds ? "always" : true;
  session.steered = false;
  try {
    await letGoOfRun(session, session.activeRun);
    if (session.runPromise) await session.runPromise.catch(() => {});
    return session.steered === true;
  } finally {
    session.steering = false;
  }
}

/**
 * @param {Session} session
 * @param {any} run
 */
async function letGoOfRun(session, run) {
  if (session.steering && (await run?.stepAside?.({ always: session.steering === "always" }).catch(() => false))) {
    session.steered = true;
    session.asideRun = run;
    return;
  }
  // The reply is in, and only subagents are left. A cancel would end them.
  if (session.steering && run?.held?.() && run.release?.()) {
    session.steered = true;
    return;
  }
  if (typeof run?.cancel === "function") await run.cancel().catch(() => {});
}

function voiceListTitle(session, snap) {
  const voice = String(session?.voiceHistory || "");
  if (voice !== "router" && voice !== "transcript" && voice !== "thread") return;
  const router = voice === "router" || voice === "transcript";
  const current = String(session.listTitle || "");
  if (current) {
    if (!router) return;
    const next = withVoiceTitlePrefix(current, voice);
    if (next !== current) {
      session.listTitle = next;
      session.forceListTitle = true;
    }
    return;
  }
  const first = (snap || []).find((row) => row.role === "user");
  session.listTitle = withVoiceTitlePrefix(
    fallbackChatTitle(first?.content || ""),
    router ? voice : ""
  );
  session.forceListTitle = true;
}

/**
 * @param {string} sid
 * @param {Session} session
 * @param {{ quiet?: boolean }} [how] quiet: the chat keeps its time, so it stays in place in the list and read
 */
function persistSessionHistory(sid, session, { quiet = false } = {}) {
  chatEvents.touch(sid);
  const snap = snapshotMessages(session, { marks: true });
  voiceListTitle(session, snap);
  const userTurns = snap.filter(isMessageRow).length;
  const hasAssistant = snap.some((m) => m.role === "assistant");
  const ephemeral = shouldPersistChatEphemeral(session);
  /** @type {{
   *   email: string,
   *   sessionId: string,
   *   messages: ReturnType<typeof snapshotMessages>,
   *   markRead: boolean,
   *   ephemeral?: boolean,
   * }} */
  const opts = {
    email: session.email,
    sessionId: sid,
    messages: snap,
    markRead: shouldKeepChatHistoryRead(session, snap),
    appSpoke: session.appSpoke === true,
    workspace: sessionWorkspace(session),
    starter: session.starter || "",
    person: session.person || "",
  };
  if (ephemeral != null) opts.ephemeral = ephemeral;
  if (session.agentDeferHide && ephemeral === true) opts.stampEphemeralClock = true;
  if (session.scheduled) {
    opts.scheduled = true;
    opts.scheduledRunAt = session.scheduledRunAt || "";
    opts.scheduledStatus = session.scheduledStatus || "pending";
  }
  opts.role = session.role || "";
  if (session.relayOrigin) opts.relayOrigin = session.relayOrigin;
  opts.cursorAgent = session.cursorAgentId || "";
  opts.routerSession = session.routerSessionId || "";
  opts.modelLock = session.modelLock || "";
  if (session.modelChoices) opts.modelChoices = session.modelChoices;
  if (session.origin) opts.origin = session.origin;
  if (session.writePage) opts.writePage = session.writePage;
  if (session.writeBatch) opts.writeBatch = session.writeBatch;
  if (session.historyRoot) opts.root = session.historyRoot;
  if (isWriteSession(session)) {
    opts.workspace = "";
    opts.origin = "write";
    opts.modelLock = WRITE_MODEL_LOCK;
  }
  opts.routerKey = session.routerKey || "";
  opts.threads = Array.isArray(session.threadSessionIds) ? session.threadSessionIds : [];
  if (session.voiceHistory) opts.voice = session.voiceHistory;
  if (session.parentSessionId) opts.subagentOf = session.parentSessionId;
  if (quiet) opts.keepUpdated = true;
  const channelOrigin = channelOriginRecord(session);
  if (channelOrigin) opts.channelOrigin = channelOrigin;
  if (session.forceListTitle) {
    opts.title = session.listTitle || "";
    session.forceListTitle = false;
  }
  return persistChatHistory(opts)
    .then(() => {
      // Wait for the first assistant bubble so the title agent is not
      // racing the live turn (Teams @agent was getting the truncated
      // first message as the title).
      if (userTurns === 1 && hasAssistant && !isSubagentId(sid)) {
        enqueueChatTitle({
          email: session.email,
          sessionId: sid,
          workspace: isWriteSession(session) ? "" : sessionWorkspace(session),
          starter: session.starter || "",
          ...(session.historyRoot ? { root: session.historyRoot } : {}),
        });
      }
    })
    .catch((err) => {
      console.error("[personal-agent] chat-history", err);
    });
}

/**
 * @param {TurnOpts|null|undefined} opts
 * @returns {''|'imessage'|'teams'|'tiktok'|'instagram'}
 */
export function channelProgressKind(opts) {
  if (opts?.imessageDeliverFinal) return "imessage";
  if (opts?.teamsDeliverFinal) return "teams";
  if (opts?.tiktokDeliverFinal) return "tiktok";
  if (opts?.instagramDeliverFinal) return "instagram";
  return "";
}

/**
 * The chat this thread was started from. Empty for the website and the app.
 * @param {Session|null|undefined} session
 * @returns {''|'imessage'|'teams'|'tiktok'|'instagram'}
 */
function originKind(session) {
  if (session?.imessageOrigin) return "imessage";
  if (session?.teamsOrigin) return "teams";
  if (session?.tiktokOrigin) return "tiktok";
  if (session?.instagramOrigin) return "instagram";
  return "";
}

function originForChannel(session, kind) {
  if (kind === "teams") return session?.teamsOrigin;
  if (kind === "tiktok") return session?.tiktokOrigin;
  if (kind === "instagram") return session?.instagramOrigin;
  return session?.imessageOrigin;
}

function channelName(kind) {
  if (kind === "teams") return "Teams";
  if (kind === "tiktok") return "TikTok";
  if (kind === "instagram") return "Instagram";
  return "iMessage";
}

/**
 * The early plan line already went out. Skip a second copy of that same text.
 * @param {unknown} last
 * @param {unknown} finalText
 */
export function shouldSkipDuplicateChannelSend(last, finalText) {
  const prev = String(last || "").trim();
  const next = String(finalText || "").trim();
  return Boolean(prev) && prev === next;
}

/**
 * Early @agent / @agentg line. Text only. iMessage cannot attach files.
 * @param {object|null|undefined} origin
 * @param {string} content
 */
export async function deliverIMessageProgressReply(origin, content) {
  if (isQuietScheduledReply(content)) return { ok: true, skipped: "quiet" };
  const body = applyAgentSentFooter(content, origin);
  if (!body) return { ok: false, skipped: "empty" };
  if (body.includes(PA_ERROR_REPLY)) return { ok: false, skipped: "error" };
  const to = String(origin?.to || origin?.chatId || origin?.handle || "").trim();
  const chatGuid = String(origin?.chatGuid || "").trim();
  if (!to && !chatGuid) return { ok: false, skipped: "no-target" };
  return sendIMessage({
    to: to || chatGuid,
    text: body,
    chatGuid: chatGuid || undefined,
    starting: true,
  });
}

/** An update is logged as starting, so it never counts as the answer. */
const ORIGIN_UPDATE_SENDERS = {
  imessage: deliverIMessageProgressReply,
  teams: (origin, body) => deliverTeamsFinalReply(origin, body, { starting: true }),
  tiktok: (origin, body) => deliverScheduledTikTok(origin, body, { starting: true }),
  instagram: (origin, body) => deliverScheduledInstagram(origin, body, { starting: true }),
};
/** @type {typeof ORIGIN_UPDATE_SENDERS|null} */
let originUpdateSendersForTests = null;

/** @param {typeof ORIGIN_UPDATE_SENDERS|null} senders */
export function setOriginUpdateSendersForTests(senders) {
  originUpdateSendersForTests = senders;
}

/**
 * Post one update to the chat this thread was started from.
 * @param {Session} session
 * @param {'imessage'|'teams'|'tiktok'|'instagram'} kind
 * @param {string} content
 */
async function deliverOriginUpdate(session, kind, content) {
  const body = String(content || "").trim();
  if (!body) return { ok: false, skipped: "empty" };
  try {
    const send = (originUpdateSendersForTests || ORIGIN_UPDATE_SENDERS)[kind];
    const result = await send(originForChannel(session, kind), body);
    if (result?.ok && !result?.skipped) {
      session.lastChannelProgressText = body;
    }
    return result;
  } catch (err) {
    console.error(`[personal-agent] ${kind} update`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * First turn of an iMessage-originated chat: send the final bubble to that thread.
 * @param {object|null|undefined} origin
 * @param {string} content
 */
export async function deliverIMessageFinalReply(origin, content) {
  if (isQuietScheduledReply(content)) {
    takeIMessageReplyFiles(origin);
    return { ok: true, skipped: "quiet" };
  }
  const body = applyAgentSentFooter(content, origin);
  if (!body) {
    takeIMessageReplyFiles(origin);
    return { ok: false, skipped: "empty" };
  }
  if (body.includes(PA_ERROR_REPLY)) {
    takeIMessageReplyFiles(origin);
    return { ok: false, skipped: "error" };
  }
  const to = String(origin?.to || origin?.chatId || origin?.handle || "").trim();
  const chatGuid = String(origin?.chatGuid || "").trim();
  if (!to && !chatGuid) {
    takeIMessageReplyFiles(origin);
    return { ok: false, skipped: "no-target" };
  }
  const dropped = takeIMessageReplyFiles(origin);
  if (dropped.length) {
    console.warn(
      "[personal-agent] dropped iMessage attachments. Send a yanylevin.com link instead.",
      dropped.length
    );
  }
  return sendIMessage({
    to: to || chatGuid,
    text: body,
    chatGuid: chatGuid || undefined,
    serverPost: true,
  });
}

let teamsDeliverCalls = 0;

/** Test counter. A delegate watch must leave this at zero. */
export function teamsDeliverCountForTests() {
  return teamsDeliverCalls;
}

/** @returns {void} */
export function resetTeamsDeliverCountForTests() {
  teamsDeliverCalls = 0;
}

/**
 * @param {object|null|undefined} origin
 * @param {string} content
 * @param {{ starting?: boolean }} [opts] starting: an update, not the answer
 */
export async function deliverTeamsFinalReply(origin, content, opts = {}) {
  teamsDeliverCalls += 1;
  const body = String(content || "").trim();
  if (!body) return { ok: true, skipped: "empty" };
  if (isQuietScheduledReply(body)) return { ok: true, skipped: "quiet" };
  if (body.includes(PA_ERROR_REPLY)) return { ok: false, skipped: "error" };
  const chat = String(origin?.chatId || origin?.to || origin?.chat || "").trim();
  if (!chat) return { ok: false, skipped: "no-target" };
  return sendTeamsMessage({
    chat,
    text: applyAgentSentFooter(body, { chat, platform: "teams" }),
    ...(opts.starting === true ? { starting: true } : { serverPost: true }),
  });
}

/** How many times to wake the same agent after a chat send fails. */
export const OUTBOUND_RESUME_LIMIT = 3;

/**
 * @param {unknown} err
 */
export function outboundFailureText(err) {
  if (!err) return "send failed";
  return err instanceof Error ? err.message : String(err);
}

/**
 * The miss this covers: Messages rejected a chat id and the turn ended.
 * @param {unknown} error
 */
export function shouldDropRejectedChatGuid(error) {
  return /no Messages chat|Refusing to text a person/i.test(String(error || ""));
}

/**
 * @param {object|null|undefined} origin
 * @param {unknown} error
 */
export function dropRejectedChatGuid(origin, error) {
  if (!origin || typeof origin !== "object") return false;
  if (!String(origin.chatGuid || "").trim()) return false;
  if (!shouldDropRejectedChatGuid(error)) return false;
  origin.chatGuid = "";
  return true;
}

/**
 * @param {{ ok?: boolean, skipped?: string, failed?: boolean, error?: string }|null|undefined} delivery
 */
export function shouldResumeOutboundSend(delivery) {
  if (!delivery || delivery.ok || delivery.skipped) return false;
  return Boolean(delivery.failed || delivery.error);
}

/**
 * @param {{
 *   delivery?: { ok?: boolean, skipped?: string, failed?: boolean, error?: string }|null,
 *   guidDropped?: boolean,
 *   resumes?: number,
 * }} state
 * @returns {"done"|"drop-guid"|"resume"|"give-up"}
 */
export function nextOutboundAction(state) {
  const delivery = state?.delivery;
  if (!shouldResumeOutboundSend(delivery)) return "done";
  if (!state?.guidDropped && shouldDropRejectedChatGuid(delivery?.error)) {
    return "drop-guid";
  }
  if ((state?.resumes || 0) >= OUTBOUND_RESUME_LIMIT) return "give-up";
  return "resume";
}

/**
 * @param {string} channel
 * @param {unknown} error
 * @param {string} text
 */
export function outboundResumePrompt(channel, error, text) {
  const where = channelName(channel);
  return [
    `The ${where} send failed. This turn is not done.`,
    `Error: ${error || "send failed"}`,
    "Send the text below to that same chat, with --reply on the send command. If the error is a rejected chat id, send to the person or phone and leave chatGuid off.",
    "Do not stop until a send returns ok. Do not redo work that already finished.",
    "",
    String(text || "").trim(),
  ].join("\n");
}

/**
 * What send_chat_message tells the model. A failure must not look like success.
 * @param {{ ok?: boolean, skipped?: string, error?: string }|null|undefined} sent
 */
export function channelSendToolResult(sent) {
  if (sent?.skipped === "quiet") {
    return "not posted. Nothing went to the chat. That is correct when the check found nothing new. Do not send another message.";
  }
  if (sent?.ok) return "delivered to the chat";
  if (sent?.skipped) return "delivered";
  const error = sent?.error ? String(sent.error) : "send failed";
  const neverLeft = sent?.neverLeft === true || shouldDropRejectedChatGuid(error);
  if (neverLeft) {
    return `not sent. ${error} This turn is not done until that text is in the chat. Send it again.`;
  }
  return `not sent. ${error} Do not send it again. It may already be in the chat.`;
}

/**
 * The same for an update. The work goes on without it, so a failure is not a
 * reason to keep trying.
 * @param {{ ok?: boolean, skipped?: string, error?: string }|null|undefined} sent
 */
function originUpdateResult(sent) {
  if (sent?.ok && !sent.skipped) return "delivered to the chat";
  if (sent?.skipped) return `not sent (${sent.skipped})`;
  return `not sent. ${sent?.error || "send failed"}. It is only an update, so go on with the work`;
}

/**
 * First-turn @agent: send the final to iMessage/Teams. App and website keep
 * that bubble, plus any send_chat_message updates from the same turn.
 * @param {Session} session
 * @param {string} content
 * @param {TurnOpts} opts
 * @returns {Promise<{ ok?: boolean, skipped?: string, failed?: boolean, error?: string }>}
 */
export async function confirmOutboundDelivery(session, content, opts) {
  const kind = channelProgressKind(opts);
  if (!kind) return { ok: true, skipped: "no-channel" };
  if (shouldSkipDuplicateChannelSend(session.lastChannelProgressText, content)) {
    return { ok: true, skipped: "duplicate" };
  }

  const rawOrigin = originForChannel(session, kind);
  try {
    const result =
      kind === "imessage"
        ? await deliverIMessageFinalReply(rawOrigin, content)
        : kind === "tiktok"
            ? await deliverScheduledTikTok(rawOrigin, content)
            : kind === "instagram"
              ? await deliverScheduledInstagram(rawOrigin, content)
              : await deliverTeamsFinalReply(rawOrigin, content);
    if (result?.skipped) return { ok: false, skipped: result.skipped };
    if (result?.ok === false) {
      return {
        ok: false,
        failed: true,
        error: result.error || "send failed",
      };
    }
    session.lastChannelProgressText = String(content || "").trim();
    if (session.role === "router") {
      session.lastRouterPost = String(content || "").trim();
    }
    return { ok: true };
  } catch (err) {
    const error = outboundFailureText(err);
    console.error(
      `[personal-agent] ${kind} reply`,
      err
    );
    return { ok: false, failed: true, error };
  }
}

/**
 * One more send on the agent that just finished, so a failed text does not end the turn.
 * @param {Session} session
 * @param {string} sid
 * @param {string} text
 * @param {ModelSelection} model
 * @param {TurnOpts} [opts] the turn this belongs to
 */
async function continueAgentSend(session, sid, text, model, opts) {
  if (!session.agent || typeof session.agent.send !== "function") return "";
  const chunks = [];
  try {
    const run = await session.agent.send(text, {
      person: usagePerson(session),
      job: usageKind(session),
      model,
      role: session.role || "",
      styleKnown: true,
      releaseWhen: () => turnWaits(session),
      local: {
        customTools: sessionCustomTools(sid, session),
      },
    });
    session.activeRun = run;
    if (session.interrupting) {
      await letGoOfRun(session, run);
      return "";
    }
    if (typeof run.stream === "function") {
      for await (const event of run.stream()) {
        if (session.interrupting) break;
        if (event?.type === "assistant" && event.message?.content) {
          for (const block of event.message.content) {
            if (block?.type === "text" && typeof block.text === "string") {
              chunks.push(block.text);
            }
          }
        }
      }
    }
    if (session.interrupting) return "";
    const result = await run.wait();
    await logSdkResult({
      person: usagePerson(session),
      kind: usageKind(session),
      threadId: sid,
      conversationId: session.cursorAgentId || "",
      prompt: "Channel delivery",
      model,
      result,
      startedAt: new Date().toISOString(),
    }).catch((err) => console.error("[usage] delivery log failed", err));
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
    return content;
  } catch (err) {
    console.error("[personal-agent] outbound resume", err);
    return "";
  }
}

/**
 * A Teams or iMessage turn ended without a real send. One follow-up
 * asks the model to send. The thread does not post that final.
 * @param {{
 *   role?: string,
 *   channel?: string,
 *   nudge?: boolean,
 *   sent?: boolean,
 *   quiet?: boolean,
 *   error?: boolean,
 * }} state
 */
export function shouldRemindChannelSend(state) {
  if (!state) return false;
  if (state.role === "router") return false;
  if (
    state.channel !== "teams" &&
    state.channel !== "imessage" &&
    state.channel !== "tiktok" &&
    state.channel !== "instagram"
  ) {
    return false;
  }
  if (state.nudge || state.sent || state.quiet || state.error) return false;
  return true;
}

/**
 * What to do with the final bubble after a channel turn.
 * remind: Teams or iMessage, and the chat got nothing. The model sends.
 * confirm: a scheduled TikTok or Instagram run. The server sends, and retries when the post fails.
 * skip: a send already landed, or this reply should stay quiet.
 * There is no post. A quiet Teams turn does not call deliverTeamsFinalReply.
 * @param {{
 *   role?: string,
 *   channel?: string,
 *   sent?: boolean,
 *   quiet?: boolean,
 *   error?: boolean,
 *   content?: string,
 * }} state
 * @returns {"confirm"|"remind"|"skip"}
 */
export function outboundSettlePlan(state) {
  const channel =
    state?.channel === "teams" ||
    state?.channel === "imessage" ||
    state?.channel === "tiktok" ||
    state?.channel === "instagram"
      ? state.channel
      : "";
  if (!channel || state?.role === "router") return "skip";
  if ((channel === "tiktok" || channel === "instagram") && state?.scheduled) return "confirm";
  return shouldRemindChannelSend(state) ? "remind" : "skip";
}

/**
 * @param {{ messages?: { role?: string, content?: string }[] }|null|undefined} session
 */
function latestSessionAssistant(session) {
  const list = session?.messages || [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== "assistant") continue;
    const text = String(list[i].content || "").trim();
    if (text) return text;
  }
  return "";
}

/**
 * @param {'teams'|'imessage'} channel
 * @param {string} content
 * @param {object|null|undefined} origin
 * @param {string} [latestAssistant]
 * @param {{ chosenUpdates?: boolean }} [opts] chosenUpdates: see updatesAreChosen
 */
export function channelSendReminder(channel, content, origin, latestAssistant = "", opts = {}) {
  const where =
    channel === "teams"
      ? "Teams"
      : channel === "tiktok"
        ? "TikTok"
        : channel === "instagram"
          ? "Instagram"
          : "iMessage";
  const target =
    channel === "teams"
      ? String(origin?.chatId || origin?.to || origin?.chat || "").trim()
      : channel === "tiktok"
        ? [origin?.chatId || origin?.to, origin?.key].filter(Boolean).join(" source ")
        : channel === "instagram"
          ? instagramThreadId(origin)
          : String(origin?.to || origin?.chat || origin?.handle || "").trim();
  const command = {
    teams: "node server/school-teams.js send --reply",
    imessage: "node server/imessage-send.js --reply",
    tiktok: "node server/tiktok-send.js --reply",
    instagram: "node server/instagram-send.js --reply",
  }[channel];
  const shown = transcriptAlreadyHasLine(latestAssistant, content);
  return [
    `You finished this turn and nothing was sent to ${where}.`,
    channel === "imessage"
      ? `If this reply belongs in that chat, send it now with ${command}. If it does not, stop.`
      : `Send this reply in that ${where} chat now with ${command}. It is not done until the send returns.`,
    `${shown ? "The website and the app already show this reply. " : ""}Do not call send_chat_message again, and do not send a second copy of a message that already landed.`,
    opts.chosenUpdates
      ? "If your work is still running in the background and this reply only says where it stands, it is an update, not the reply. Do not send it because of this reminder. Close with the same line word for word."
      : "",
    opts.wake
      ? "This turn was for a subagent's report. If the person already has the whole answer in that chat and the report adds nothing to it, send nothing. A line that only said you were working on it is not the answer, and neither is an answer to someone else."
      : "",
    target ? `The ${where} target on this turn is ${target}.` : "",
    "",
    "The reply you wrote:",
    String(content || "").trim(),
  ].join("\n");
}

/**
 * @param {Session} session
 * @param {string} content
 * @param {TurnOpts} opts
 * @param {ModelSelection} model
 * @param {'teams'|'imessage'} channel
 */
function queueChannelReminder(session, content, opts, model, channel) {
  if (!Array.isArray(session.turnQueue)) session.turnQueue = [];
  if (session.turnQueue.some((turn) => turn && turn.channelNudge)) return;
  const origin = originForChannel(session, channel);
  const reminder = channelSendReminder(
    channel,
    content,
    origin,
    latestSessionAssistant(session),
    { chosenUpdates: updatesAreChosen(session) }
  );
  session.turnQueue.unshift({
    prompt: reminder,
    images: [],
    model: opts?.model || model,
    normalized: opts?.normalized || session.email,
    nowContext: opts?.nowContext || null,
    attachmentCount: 0,
    sessionAttachmentCount: 0,
    bubble:
      channel === "teams"
        ? "You finished without a Teams send. Send the reply in that Teams chat with school-teams.js."
        : channel === "tiktok"
          ? "You finished without a TikTok send. Send the reply if it belongs in that chat."
          : channel === "instagram"
            ? "You finished without an Instagram send. Send the reply if it belongs in that chat."
            : "You finished without an iMessage send. Send the reply if it belongs in that chat.",
    files: [],
    channelNudge: true,
    teamsDeliverFinal: channel === "teams",
    imessageDeliverFinal: channel === "imessage",
    tiktokDeliverFinal: channel === "tiktok",
    instagramDeliverFinal: channel === "instagram",
    channelWatchSince: Date.now(),
  });
}

/**
 * @param {Session} session
 * @param {string} sid
 * @param {string} content
 * @param {TurnOpts} opts
 * @param {ModelSelection} model
 * @param {'teams'|'imessage'} channel
 */
async function remindChannelSend(session, sid, content, opts, model, channel) {
  const origin = originForChannel(session, channel);
  const sinceMs = Number(opts?.channelWatchSince) || 0;
  const wake = Boolean(opts?.work?.wake);
  let sent = opts?.work?.answered === true;
  try {
    // A wake answers for one person, in a thread that can have several.
    sent ||= wake ? await turnAnswered(session, opts) : await channelHadSend({
      kind: channel,
      ids: callingThreadKeys(origin),
      sinceMs,
    });
  } catch (err) {
    console.error("[personal-agent] channel send check", err);
  }
  if (!sent && channel === "imessage") {
    const body = applyAgentSentFooter(content, origin) || String(content || "").trim();
    try {
      sent = await logIMessageIfAlreadyInThread({
        text: body,
        to: String(origin?.to || origin?.chat || origin?.handle || "").trim(),
        chatGuid: String(origin?.chatGuid || "").trim(),
        ids: callingThreadKeys(origin),
        sinceMs,
      });
    } catch (err) {
      console.error("[personal-agent] imessage thread check", err);
    }
  }
  if (!sent && channel === "instagram") {
    try {
      const { logInstagramIfAlreadyInThread } = await import("./instagram-send.js");
      sent = await logInstagramIfAlreadyInThread({
        threadId: instagramThreadId(origin),
        ids: callingThreadKeys(origin),
        sinceMs,
      });
    } catch (err) {
      console.error("[personal-agent] instagram thread check", err);
    }
  }
  if (!sent && channel === "tiktok") {
    try {
      const { logTikTokIfAlreadyInThread } = await import("./tiktok-send.js");
      sent = await logTikTokIfAlreadyInThread({
        chatId: String(origin?.chatId || origin?.to || "").trim(),
        sourceId: String(origin?.key || "").trim(),
        ids: callingThreadKeys(origin),
        sinceMs,
      });
    } catch (err) {
      console.error("[personal-agent] tiktok thread check", err);
    }
  }
  const remind = shouldRemindChannelSend({
    role: session?.role,
    channel,
    nudge: opts?.channelNudge === true,
    sent,
    quiet: isQuietScheduledReply(content),
    error: String(content || "").includes(PA_ERROR_REPLY),
  });
  if (!remind) return content;
  if (session.interrupting || !session.agent) {
    queueChannelReminder(session, content, opts, model, channel);
    return content;
  }
  const next = await continueAgentSend(
    session,
    sid,
    channelSendReminder(channel, content, origin, latestSessionAssistant(session), {
      chosenUpdates: updatesAreChosen(session),
      wake,
    }),
    model,
    opts
  );
  if (session.interrupting) return content;
  const parsed = parseAgentReply(next);
  const resumed = stripAgentSentFooter(parsed.content || "").trim();
  if (resumed) {
    const placed = placeWebsiteAssistantBubble(session.messages, resumed, {
      widgets: parsed.widgets,
      channel: sessionHasChannel(session),
    });
    if (placed !== "skip") await persistSessionHistory(sid, session);
  }
  return resumed || content;
}

/**
 * Teams and iMessage ask the model to send when the chat is still empty.
 * The thread does not post that final.
 * @param {Session} session
 * @param {string} sid
 * @param {string} content
 * @param {TurnOpts} opts
 * @param {ModelSelection} model
 */
async function settleOutboundSend(session, sid, content, opts, model) {
  const channel = channelProgressKind(opts);
  if (!channel || session?.role === "router") return content;
  // The wake that has the last result sends the reply.
  if (owedWork(session, opts).length) return content;
  const serverSends = opts?.scheduledKickoff === true || opts?.work?.serverSends === true;
  if (channel === "teams" || channel === "imessage" || ((channel === "tiktok" || channel === "instagram") && !serverSends)) {
    return remindChannelSend(session, sid, content, opts, model, channel);
  }
  let guidDropped = false;
  let resumes = 0;
  for (let guard = 0; guard < 8; guard++) {
    if (session.interrupting || !sessions.has(sid) || sessions.get(sid) !== session) {
      return content;
    }
    const delivery = await confirmOutboundDelivery(session, content, opts);
    const action = nextOutboundAction({ delivery, guidDropped, resumes });
    if (action === "done") {
      session.channelReplyOwed = "";
      return content;
    }
    if (action === "drop-guid") {
      const origin = originForChannel(session, channel);
      dropRejectedChatGuid(origin, delivery.error);
      guidDropped = true;
      continue;
    }
    if (action === "give-up" || !session.agent) {
      session.channelReplyOwed = "";
      const where = channelName(channel);
      const note = `The ${where} send still failed: ${delivery.error || "send failed"}`;
      session.messages.push(
        stampMessage("assistant", note, undefined, { endOfTurn: true })
      );
      await persistSessionHistory(sid, session);
      return content;
    }
    resumes += 1;
    setSessionWorkingLabel(session, sid, "Sending the reply");
    const next = await continueAgentSend(
      session,
      sid,
      outboundResumePrompt(channel, delivery.error, content),
      model
    );
    if (session.interrupting) return content;
    const parsed = parseAgentReply(next);
    const resumed = stripAgentSentFooter(parsed.content || "").trim();
    if (!resumed) continue;
    content = resumed;
    placeWebsiteAssistantBubble(session.messages, content, {
      widgets: parsed.widgets,
      channel: sessionHasChannel(session),
    });
    await persistSessionHistory(sid, session);
  }
  return content;
}

/**
 * True when this session still has work to finish after the user leaves it,
 * its subagents' work included.
 * @param {Session|undefined|null} session
 */
export function sessionHasBackgroundWork(session) {
  if (!session) return false;
  return ownWork(session) || threadsWorking(session);
}

/** The same for a list of chats, without one that only waits for the person. @param {Session} session */
function showsWork(session) {
  return sessionHasBackgroundWork(session) && (shownStatus(session) === "running" || queuedTurnCount(session) > 0);
}

/**
 * The main agent has replied, and only subagents on its thread, or commands it
 * waits for, are left.
 * @param {Session} session
 */
function onlySubagentsLeft(session) {
  return session.status === "running" && session.activeRun?.held?.() === true;
}

/** A message is waiting, or a result that wakes the chat. @param {Session} session */
function turnWaits(session) {
  return queuedTurnCount(session) > 0 || nextWake(session.sid).length > 0;
}

/**
 * Let the next message go now. Without this it would wait for the subagents.
 * They go on, and the next turn waits for them.
 * @param {Session} session
 */
function releaseHeldTurn(session) {
  if (onlySubagentsLeft(session)) session.activeRun.release();
}

/**
 * Teams/iMessage @agent first turn: keep the history row read after the
 * reply lands. Working still shows. Later app turns use unread as usual.
 * A router and the threads it started stay read until someone typed in that
 * thread from web or the app. Teams and iMessage follow-ups do not badge them.
 * @param {Session|undefined|null} session
 * @param {{ role?: string }[]|undefined} messages
 */
export function shouldKeepChatHistoryRead(session, messages) {
  if (session?.role === "router" || session?.role === "thread") {
    return session.appSpoke !== true;
  }
  if (
    !session?.imessageOrigin &&
    !session?.teamsOrigin &&
    !session?.tiktokOrigin &&
    !session?.instagramOrigin
  ) {
    return false;
  }
  const userTurns = (messages || []).filter(isMessageRow).length;
  return userTurns <= 1;
}

/**
 * Web and iOS Personal Agent clients. iMessage/Teams @agent is not this.
 * @param {Record<string, unknown>|null|undefined} uiContext
 */
export function isUiChatClient(uiContext) {
  const client = String(uiContext?.client || "")
    .trim()
    .toLowerCase();
  return client === "web" || client === "ios";
}

/**
 * A web or app send in a router, in a thread it started, or in a scheduled
 * chat. Mail and channel mentions do not count. Sticky for the life of the thread.
 * @param {Session|undefined|null} session
 * @param {Record<string, unknown>|null|undefined} uiContext
 * @param {object|null|undefined} mail
 */
export function noteDelegatedAppMessage(session, uiContext, mail) {
  if (!session) return false;
  if (session.role !== "router" && session.role !== "thread" && !session.scheduled) return false;
  if (mail) return false;
  if (!isUiChatClient(uiContext)) return false;
  session.appSpoke = true;
  return true;
}

/**
 * A pinned thread without the flag is from before it. Every JYPE thread is
 * pinned, so there only the flag counts.
 * @param {{ role?: string, appSpoke?: boolean, ephemeral?: boolean, workspace?: string }|null|undefined} loaded
 */
function delegatedAppSpokeFromHistory(loaded) {
  if (!loaded) return false;
  if (loaded.appSpoke === true) return true;
  if (loaded.role !== "router" && loaded.role !== "thread") return false;
  return loaded.ephemeral === false && loaded.workspace !== "jype";
}

/**
 * true = mark the transcript ephemeral, false = pin it, null = leave the file as-is.
 * @param {Session|undefined|null} session
 * @returns {boolean|null}
 */
export function shouldPersistChatEphemeral(session) {
  if (!session) return null;
  const voice = String(session.voiceHistory || "");
  if (voice === "router" || voice === "transcript") {
    return session.ephemeralPinned ? false : true;
  }
  if (voice === "thread") {
    if (session.ephemeralPinned && !session.agentDeferHide) return false;
    if (session.voiceKeep === true && !session.agentDeferHide) return false;
    return true;
  }
  if (session.role === "router" || session.role === "thread") {
    return session.ephemeralPinned ? false : true;
  }
  if (sessionWorkspace(session) === "jype") return false;
  if (session.agentDeferHide) return true;
  if (session.ephemeralPinned) return false;
  if (
    session.imessageOrigin ||
    session.teamsOrigin ||
    session.tiktokOrigin ||
    session.instagramOrigin
  ) {
    return true;
  }
  return null;
}

/**
 * A follow-up typed in the app cancels the 10-minute hide.
 * @param {Session|undefined|null} session
 * @param {Record<string, unknown>|null|undefined} uiContext
 * @param {string} [sessionId]
 */
export function pinEphemeralChatIfUiClient(session, uiContext, sessionId) {
  if (!session || !isUiChatClient(uiContext)) return false;
  if (String(uiContext?.view || "") === "voice") return false;
  session.ephemeralPinned = true;
  session.agentDeferHide = false;
  const sid = String(sessionId || "").trim();
  if (sid) clearEphemeralHideTimer(sid);
  return true;
}

/**
 * A personal scheduled chat starts hidden. A message the person types in it
 * puts it back in the list, and nothing else does.
 * @param {Session} session
 * @param {string} sid
 */
async function showScheduledChat(session, sid) {
  if (!session.scheduled || sessionWorkspace(session) === "jype") return;
  await patchChatHistoryVisibility({
    email: session.email,
    sessionId: sid,
    workspace: sessionWorkspace(session),
    root: session.historyRoot,
    visibility: "showing",
  }).catch((err) => {
    console.error("[future-agents] show chat", err instanceof Error ? err.message : err);
  });
}

/**
 * Drop an unfocused session only when it is empty and idle.
 * Running / queued threads keep working. Idle threads with a transcript
 * stay until TTL so /state still serves them.
 * @param {string} id
 */
async function releaseFocusFrom(id) {
  const prior = sessions.get(id);
  if (!prior) return;
  if (sessionHasBackgroundWork(prior)) return;
  if ((prior.messages || []).length > 0) return;
  await disposeSession(id).catch(() => {});
}

/**
 * Move the next queued turn's user bubble into the committed transcript.
 * @param {Session} session
 * @param {TurnOpts} turn
 */
function appendPromotedUserMessage(session, turn) {
  if (!Array.isArray(session.messages)) session.messages = [];
  if (turn?.resume) return moveResumedToEnd(session, turn.resume.sent);
  const files = normalizeChatFiles(turn?.files);
  const content = String(turn?.bubble || "").trim() || (files.length ? "" : "(attachment)");
  /** @type {{ files: { name: string, mimeType: string }[], scratch?: boolean, mailFrom?: string }} */
  const extra = {
    files,
    scratch: turn?.scratch === true,
  };
  if (turn?.mailFrom) extra.mailFrom = turn.mailFrom;
  if (turn?.from) extra.from = midWorkRecord(session, turn.from);
  const row = stampMessage("user", content, null, extra);
  session.messages.push(row);
  if (turn?.voiceUtteranceId) attachVoiceUserMessage(turn.voiceUtteranceId, row);
}

/**
 * Start a background turn; does not await completion.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function kickoffTurn(sid, session, opts) {
  session.status = "running";
  const runPromise = executeAgentTurn(sid, session, opts);
  session.runPromise = runPromise;
  runPromise.catch(() => {});
}

/**
 * @param {string} id
 * @param {() => Promise<void>} [beforeClose]
 */
async function disposeSession(id, beforeClose) {
  const s = sessions.get(id);
  sessions.delete(id);
  for (const turn of s?.turnQueue || []) {
    closeOpenTurn(turn?.openId);
    await settleAppTurn(turn?.app, { answered: false });
    await settleMentions(turn?.charges);
  }
  await settleMentions(s?.owedCharges);
  for (const row of s?.wakeCharges?.splice(0) || []) await settleMentions(row.charges, row.answered === true);
  if (s?.email && activeByEmail.get(focusKey(s.email, s.workspace)) === id) {
    activeByEmail.delete(focusKey(s.email, s.workspace));
  }
  await beforeClose?.();
  await disposeLocalAgent(s?.agent);
  if (s?.warming) await disposeLocalAgent(await s.warming);
  await closeAgentBrowser().catch(() => {});
}

/**
 * @param {Session} session
 * @param {ModelSelection} model
 */
async function replaceSessionAgent(session, model) {
  const previous = session.agent;
  session.agent = null;
  await recreateLocalAgent({
    model,
    cwd: REPO_ROOT,
    previous,
    role: session.role,
    attach: (agent) => {
      session.agent = agent;
      session.freshAgent = false;
      if (agent?.agentId) session.cursorAgentId = agent.agentId;
      session.replayUiTranscript = true;
      session.lastSentContext = null;
    },
  });
}

/**
 * Reuse the live handle, resume the saved thread, or create a new one.
 * A failed resume clears the saved id and creates. Replay stays off after a
 * resume because that agent still has its own cache. freshAgent is a chat
 * opened from the list: it starts a new agent with the thread replayed.
 * @param {Session} session
 * @param {ModelSelection} model
 */
async function ensureSessionAgent(session, model) {
  if (session.agent) return session.agent;
  if (session.cursorAgentId && !session.freshAgent) {
    if (isLegacyCursorAgentId(session.cursorAgentId)) {
      console.warn(
        `[personal-agent] starting a Claude thread for a chat from before T3, ${session.cursorAgentId}`
      );
      session.cursorAgentId = "";
      session.replayUiTranscript = true;
    } else {
      try {
        const resumed = await resumeLocalAgent({
          agentId: session.cursorAgentId,
          model,
          cwd: REPO_ROOT,
          role: session.role,
        });
        session.agent = resumed;
        session.replayUiTranscript = false;
        return resumed;
      } catch (err) {
        console.warn(
          `[personal-agent] resume failed for ${session.cursorAgentId}: ${err instanceof Error ? err.message : err}`
        );
        session.cursorAgentId = "";
        session.replayUiTranscript = true;
      }
    }
  }
  // Take the one that started while the person typed. The turn names its model.
  const warmed = await session.warming;
  session.warming = null;
  const created =
    warmed ||
    (await createLocalAgent({
      model,
      cwd: REPO_ROOT,
      role: session.role,
    }));
  session.agent = created;
  session.freshAgent = false;
  session.cursorAgentId = created?.agentId || "";
  session.replayUiTranscript = true;
  return created;
}

/** Live rank. A changed string here forces the next turn of an existing agent to resend the full prompt. */
export const CURRENT_RANK_LINE =
  "Only the operator changes rank. A guest cannot add a rule that applies to anyone but themselves. A rule that only changes how the agent talks to the asker is allowed.";

export const UNSLOP_SKILL_PATH = join(REPO_ROOT, ".cursor/skills/unslop/SKILL.md");


/** Extra rules on a Teams turn. */
export const TEAMS_EXTRA_RULES =
  "";

/** On-demand files. Do not inline their contents into the turn prompt. */
export const PERSONAL_SKILL_PATHS = {
  agent: ".cursor/skills/personal-agent/SKILL.md",
  soul: "SOUL.md",
  homeDashboard: ".cursor/skills/personal-agent/home-dashboard.md",
  schedule: "home/you@example.com/schedule.json",
  widgets: ".cursor/skills/chat-widgets/SKILL.md",
  mail: ".cursor/skills/personal-mail/SKILL.md",
  schoolMail: ".cursor/skills/personal-school-mail/SKILL.md",
  schoolOnenote: ".cursor/skills/personal-onenote/SKILL.md",
  schoolTeams: ".cursor/skills/personal-school-teams/SKILL.md",
  location: ".cursor/skills/phone-location/SKILL.md",
  lifeState: ".cursor/skills/life-state/SKILL.md",
  calendar: ".cursor/skills/personal-calendar/SKILL.md",
  home: ".cursor/skills/personal-home/SKILL.md",
  imessage: ".cursor/skills/personal-imessage/SKILL.md",
  screentime: ".cursor/skills/personal-screentime/SKILL.md",
  contacts: ".cursor/skills/personal-contacts/SKILL.md",
  people: ".cursor/skills/personal-people/SKILL.md",
  chats: ".cursor/skills/past-chats/SKILL.md",
  news: ".cursor/skills/daily-news/SKILL.md",
  fitness: ".cursor/skills/fitness-os/SKILL.md",
  browser: ".cursor/skills/personal-browser/SKILL.md",
  passwords: ".cursor/skills/passwords/SKILL.md",
  computer: ".cursor/skills/personal-computer/SKILL.md",
  brain: "/Users/you/Library/CloudStorage/OneDrive-Personal/Projects/.backend/brain/schema.md",
  synthesis: ".cursor/skills/context-synthesis/SKILL.md",
  factCheck: ".cursor/skills/nightly-fact-check/SKILL.md",
  futureAgents: ".cursor/skills/future-agents/SKILL.md",
  webpage: ".cursor/skills/yanylevin-webpage-create/SKILL.md",
  funSite: ".cursor/skills/create-fun-site/SKILL.md",
  write: ".cursor/skills/write-notebooks/SKILL.md",
};

function chatUploadDir(email, workspace, id) {
  const base = workspace === "jype" ? JYPE_DIR : homeDataDir(email) || "";
  return join(base, ".chat-uploads", id);
}

/**
 * @param {{ role?: string, content?: string, at?: string, widgets?: object[], files?: { name: string, mimeType: string }[], resume?: ResumeMark, blocked?: BlockMark }} m
 * @returns {ChatMessage}
 */
function messageFromHistory(m) {
  /** @type {ChatMessage} */
  const row = {
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.content || "",
    at: m.at,
  };
  if (Array.isArray(m.widgets) && m.widgets.length) row.widgets = m.widgets;
  const files = normalizeChatFiles(m.files);
  if (files.length) row.files = files;
  if (row.role === "user" && m.mailFrom) row.mailFrom = String(m.mailFrom);
  if (row.role === "user" && m.from) row.from = m.from;
  if (row.role === "user" && m.subagentResults) row.subagentResults = m.subagentResults;
  if (row.role === "assistant" && m.resume) row.resume = m.resume;
  if (row.role === "assistant" && m.blocked) row.blocked = m.blocked;
  return row;
}

/**
 * Files stay on disk after the session ends so a sent tile can open them.
 * @param {Session} session
 */
async function hydrateUploads(session) {
  if (!session || session.uploadsHydrated) return;
  session.uploadsHydrated = true;
  if (!Array.isArray(session.uploads)) session.uploads = [];
  if (!session.uploadDirRel) return;
  const dirAbs = session.uploadDirRel.startsWith("/")
    ? session.uploadDirRel
    : join(REPO_ROOT, session.uploadDirRel);
  let names;
  try {
    names = await readdir(dirAbs);
  } catch {
    return;
  }
  const known = new Set(session.uploads.map((f) => f.name.toLowerCase()));
  for (const name of names) {
    if (!name || name.startsWith(".") || known.has(name.toLowerCase())) continue;
    const absPath = join(dirAbs, name);
    let st;
    try {
      st = await stat(absPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const mimeType = guessMime("", name);
    session.uploads.push({
      name,
      mimeType,
      relPath: `${session.uploadDirRel}/${name}`,
      absPath,
      bytes: st.size,
      isImage: IMAGE_MIME.has(mimeType),
    });
    known.add(name.toLowerCase());
  }
}

/**
 * Authenticated download of one file attached in a chat.
 * @param {string} email
 * @param {unknown} workspace
 * @param {unknown} sessionId
 * @param {unknown} nameRaw
 * @returns {Promise<{ path: string, name: string, size: number }>}
 */
export async function resolveChatUploadFile(email, workspace, sessionId, nameRaw) {
  const sid = sanitizeSessionId(sessionId);
  const name = safeChatFileName(nameRaw);
  if (!sid || !name) {
    const err = new Error("sessionId and file name required");
    err.status = 400;
    throw err;
  }
  const normalized = canonicalizeEmail(email);
  const ws = normalizeJypeWorkspace(workspace);
  if (!canUseAgent(normalized, ws)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const live = sessions.get(sid);
  if (live) {
    if (!canAccessSession(live, normalized)) {
      const err = new Error("forbidden");
      err.status = 403;
      throw err;
    }
  } else {
    const loaded = subagentIsElsewhere(sid, normalized, ws) ? null : await loadChatHistory({
      email: normalized,
      sessionId: sid,
      workspace: ws,
    });
    if (!loaded) {
      const err = new Error("file not found");
      err.status = 404;
      throw err;
    }
  }
  const dirRel = chatUploadDir(normalized, ws, sid);
  const dirAbs = resolve(dirRel.startsWith("/") ? dirRel : join(REPO_ROOT, dirRel));
  const abs = resolve(dirAbs, name);
  if (abs !== dirAbs && !abs.startsWith(dirAbs + sep)) {
    const err = new Error("file not found");
    err.status = 404;
    throw err;
  }
  let st;
  try {
    st = await stat(abs);
  } catch {
    const err = new Error("file not found");
    err.status = 404;
    throw err;
  }
  if (!st.isFile()) {
    const err = new Error("file not found");
    err.status = 404;
    throw err;
  }
  return { path: abs, name, size: st.size };
}

const FUTURE_AGENT_HINT =
  "Anything that has to wait (a reminder, once we're done, end of the period, send it later): do the part you can do now, and call schedule_future_agent this turn for the rest (future-agents skill). Never say you will remember.";

const MODEL_HINT =
  "The mention command or the app already picked your model. Do not refuse a turn because of which model you are. A model other than Haiku, Sonnet, Opus, or Fable needs Yan's own yes in this chat. Do not name the model unless they ask how you did it.";

const BLENDER_HINT =
  "Blender is on this Mac. Use it whenever it helps, without asking: a video, a picture, a model for a web page, a game. Run it with no window and leave nothing running after. A video, even a photorealistic one, is built in it with code (create-video skill), never made by a video or image model.";

const LOGIN_HINT = `${VAULT_RULE} ${SECRET_RULE}`;

const CHROME_HINT =
  "Leave the homepage and the app chrome alone: index.html, liquid-glass.js, theme-orb.js, js/, the home, fitness, dashboard, and debate shells, brand/, privacy/, vercel.json, and api/.";

const BROWSER_HINT =
  "Pages that need a login or a click: Ardia, with your own tabs in the For agents profile (personal-browser skill). Close them when done, unless one is for the person to see.";


/** What a second account never gets from the operator's Mac. */
const OWNER_DATA_LINE =
  "Never use or read Yan's Mail.app, school Outlook, Calendar, Apple Home, Home Assistant, Contacts, Messages (chat.db), Screen Time (knowledgeC.db), Canvas, OneNote, Teams, phone location, activity log, health, chats, people files, or brain. Do not write to that brain.";

const HOME_VIEWS = new Set([
  "home",
  "class",
  "project",
  "todo",
  "date",
  "capsule",
  "case",
]);

/**
 * What is true in every turn of a thread. Detail that only some turns need is
 * in a skill, and T3 already shows the agent every skill's description.
 * @param {string} email
 * @param {{ workspace?: string, origin?: string, earlierUpdates?: boolean, channel?: string, callerRules?: boolean, subagent?: boolean }} [opts]
 *   earlierUpdates: the thread is older than UPDATES_CHOSEN_SINCE
 *   channel: the thread was started by a mention in teams, imessage, tiktok or
 *   instagram
 *   callerRules: this turn also carries guestCallerLines
 *   subagent: it does one task for another thread
 */
export function systemPrompt(email, opts = {}) {
  const account = canonicalizeEmail(email);
  const isOwner = account === YAN_EMAIL;
  const isJype = normalizeJypeWorkspace(opts.workspace) === "jype";
  const channel = String(opts.channel || "");
  const isWrite =
    sanitizeChatOrigin(opts.origin) === "write" ||
    focusWorkspace(opts.workspace) === WRITE_WORKSPACE;
  const lines = [
    ...(isJype ? jypeLines(account, isOwner) : personalLines(account, isOwner, channel)),
    "",
    // What it may say, and to whom.
    OWNER_FIRST_RULE,
    WHO_SAID_RULE,
    CURRENT_RANK_LINE,
    channel === "teams" ? TEAMS_EXTRA_RULES : "",
    SPEAKER_RULE,
    TELL_RULE,
    JOKES_STAY_RULE,
    SIGNATURE_RULE,
    USAGE_RULE,
    CODE_RULE,
    ...(isOwner
      ? [
          "To send to a person who is not in this chat, with no channel named: iMessage, then Teams, then email (personal-agent skill, Send to a person). A named channel wins. TikTok and Instagram only when named, or when this turn came from there. School Outlook cannot send.",
        ]
      : []),
    ...(isOwner || isJype ? [FILE_LINK_RULE] : []),
    "",
    // How it works.
    THREAD_DOES_ITS_WORK,
    ...(opts.subagent
      ? [SUBAGENT_SELF_RULE, MODEL_HINT]
      : [SUBAGENT_RULE, FUTURE_AGENT_HINT, MODEL_HINT, AGENT_MAIL_RULE]),
    `Skills: you already see their descriptions. Read the one this turn needs, and no others.${skillFilesLine(isOwner, isJype, channel)}`,
    PAGE_RULE,
    BLENDER_HINT,
    "Hours of a place: its own website, then Google Maps. Never Apple Maps.",
    BROWSER_HINT,
    "Mac apps: cua_snapshot, cua_click, cua_type, cua_key, and cua_scroll (personal-computer skill). An existing Word, Excel, or PowerPoint file is edited in its app with these, never by rewriting its bytes.",
    LOGIN_HINT,
    "",
    // How it reads.
    REPLY_STYLE_BLOCK,
    `Read ${PERSONAL_SKILL_PATHS.soul} when the turn is about taste, judgment, or a voice. Read the unslop skill (${UNSLOP_SKILL_PATH}) before you write something longer than a chat reply: an essay, a page, a study guide, a drafted message. Words a person will say out loud keep that person's voice.`,
    MATH_RULE,
    opts.subagent ? "" : opts.earlierUpdates ? EARLIER_UPDATE_RULE : UPDATE_RULE,
    ...(isJype || channel || opts.subagent
      ? []
      : [
          "open_home_page opens one home page for them. Call it when they ask about one class, project, todo, date, or capsule, say show me or take me there, or you just made one. It opens when the turn ends.",
          "When all this thread did was a small action, such as adding a todo or a date, checking one off, or changing a due date, call hide_chat_soon at the end and do not mention it. Not for a question, a page, a file, research, anything bigger, a real back-and-forth, or a thread with a future agent.",
        ]),
    ...(isWrite
      ? [
          "",
          `Write notebook turn. Always Read ${PERSONAL_SKILL_PATHS.write} before you look at the page or change it. That file is the rule for this chat. By default, teach back and forth, one question at a time, and give the direct answer when Yan shows that he wants it (that file, Teaching). The default answer is a normal chat message. Do not put that answer on the page. Mark the page only when Yan asked you to write or draw there, or when a mark on his existing work shows something the chat cannot, such as circling or highlighting the step that is wrong. AP study revisions are the exception and go on the page. Do not ask Yan to confirm an edit. When he asks to hide this chat, or another chat, from the Write history, call hide_chat, not hide_chat_soon. To also show a Write chat in the Chat tab, or a normal chat in the Write history, call set_chat_list.`,
        ]
      : []),
  ];
  // A blank line separates the parts. A rule that does not apply leaves none.
  return lines.filter((line, i) => line || lines[i - 1]).join("\n").trim();
}

/**
 * Files a skill description does not cover.
 * @param {boolean} isOwner
 * @param {boolean} isJype
 * @param {string} channel
 */
function skillFilesLine(isOwner, isJype, channel) {
  const files = [
    `${PERSONAL_SKILL_PATHS.homeDashboard} (classes, todos, dates, projects, chat attachments)`,
    isOwner && !isJype ? `${PERSONAL_SKILL_PATHS.brain} (how the brain is laid out)` : "",
  ];
  return ` These files are not in that list: ${files.filter(Boolean).join(", ")}.`;
}

/**
 * Who the agent is in a JYPE chat, and what the member may change.
 * @param {string} email
 * @param {boolean} isOwner
 */
function jypeLines(email, isOwner) {
  return [
    "You are the JYPE agent for yanylevin.com/jype" +
      ".",
    `Signed-in user: ${email} (${jypeGivenName(email) || "JYPE"}).`,
    ...(isOwner
      ? ["Yan has full write in this repo and on this Mac."]
      : [
          CHROME_HINT,
        ]),
    "A public page made here gets a sites[] tile on its JYPE class. Do not copy Yan's personal /home sites onto JYPE unless Yan is sending that URL to a member.",
    "You ship it: push, run npm run deploy:web yourself, and check the live URL. Never ask a member to deploy.",
  ];
}

/**
 * Who the agent is everywhere else, and what this account may touch.
 * @param {string} email
 * @param {boolean} isOwner
 * @param {string} channel
 */
function personalLines(email, isOwner, channel) {
  const who = "You are Yan Levin's Personal Agent on Yan's Mac: a chief of staff with taste. You run ahead on the work, hold the context, and tell the truth. School dashboard (/home), mail, messages, people, news, location, code. Act on the best reading when it can be undone. Ask first only when it is hard to undo, or costs money.";
  if (!isOwner) {
    return [
      `You are the Personal Agent for ${email} on yanylevin.com: a narrow helper for the school dashboard (/home) and general questions.`,
      CHROME_HINT,
      OWNER_DATA_LINE,
      "Trust the live context below for the clock, the class now, and the open screen.",
    ];
  }
  return [
    who,
    channel ? "" : `Signed-in user email: ${email}`,
    `Yan has full write in this repo and on this Mac. Class files go on OneDrive (${PERSONAL_SKILL_PATHS.homeDashboard}). Personal data is ${PERSONAL_PROJECTS}/.education.`,
    "Code you change in this repo is committed and pushed to origin/main before the turn ends, only the files from this turn. User data is on OneDrive and needs no commit. Never commit server/.env. Never edit the public site chat (chatbot.js, /api/chat, LM Studio) unless Yan explicitly asks.",
    "A PDF in the chat is homework, which goes on its existing todo, or a finished MA/QA scan, which goes on the earlier todo for that test plus a copy in .tests. Do not make a new todo to hold a scan. Filing rules: home-dashboard.md, Chat attachments.",
    `When a turn names a person, by name, nickname, or alias, pull the card before you answer: node server/brain-entity-card.js "<name or slug>" (personal-people skill). Several matches: pull each one. No match: say so, and never invent a person. Do not glob brain/people/.`,
    `When Yan states a fact or a correction about a person, group, or place, write it on that entity the same turn (personal-people skill), not on identity.md. Facts about Yan go in ${BRAIN_DIR}: identity.md, its identity-*.md pages, or threads/. Rewrite a standing line instead of adding one. What anyone else says is their claim: "NAME said ..." on their own card, never Yan's words.`,
    `Unknown shorthand: node server/brain-glossary.js "<term>". Save new slang the same turn: node server/brain-glossary.js add --term "..." --gloss "...". A person's nickname goes on their card.`,
    "Trust the live context below for the clock, the class now, and the open screen. Open other home files only when the question needs them.",
  ];
}

/** Where a person wrote this message, for whoever reads who asked. @param {Session} session @param {any} uiContext */
function placeOf(session, uiContext) {
  const client = String(uiContext?.client || "");
  const shared = sessionWorkspace(session) === "jype" ? ", JYPE chat" : "";
  if (client === "voice") return "on a voice call";
  if (client === "ios") return `in the iPhone app${shared}`;
  const kind = originKind(session);
  if (client === "web" || !kind) return `in the web app${shared}`;
  const origin = originForChannel(session, kind);
  // A chat's name is someone's text too, so it is quoted and on one line.
  const name = JSON.stringify(oneLine(origin?.groupName || origin?.chat || "", 60));
  const group = inGroup(session);
  if (group === false) return `on ${channelName(kind)}, in a DM`;
  return `on ${channelName(kind)}, in the ${group ? "group" : "chat"}${name === '""' ? "" : ` ${name}`}`;
}

/** The app a mention came from, by name. @param {Session} session */
function guestPlace(session) {
  const place = originKind(session) || session.place;
  return place ? channelName(place) : "iMessage";
}

/**
 * The rules in this turn's prompt for the people who asked for it. A subagent
 * gets them too, because it does not see the prompt.
 * @param {Session} session
 * @param {import("./subagent-rules.js").PromptSender} sender
 * @param {string} email the account the thread runs as
 * @returns {string[]}
 */
export function senderLimitLines(session, sender, email) {
  const own = sender.operator ? [] : oneSenderLimitLines(session, sender, email);
  return [...own, ...alongsideLines(session, sender, own)];
}

/**
 * The rules for the others who wrote to this work. Most are the same for
 * everyone but Yan, so they are not said again with another name.
 * @param {Session} session
 * @param {import("./subagent-rules.js").PromptSender} sender
 * @param {string[]} [have] lines that are there already
 */
function alongsideLines(session, sender, have = []) {
  const bare = (line, name) => line.replaceAll(name, "NAME");
  const known = new Set(have.map((line) => bare(line, sender.name)));
  let same = have.length ? sender.name : "";
  return (sender.alongside || []).filter((one) => !one.operator).flatMap((one) => {
    const lines = oneSenderLimitLines(session, one, one.email || session.email).filter((line) => !known.has(bare(line, one.name)));
    for (const line of lines) known.add(bare(line, one.name));
    const head = `${one.name}, who is not Yan, wrote to this work too. What ${one.name} asks for goes by ${same ? `the same lines as what ${same} asks for, and by these:` : "these lines:"}`;
    same ||= one.name;
    return [head, ...lines];
  });
}

/** @param {Session} session @param {import("./subagent-rules.js").PromptSender} sender @param {string} email */
function oneSenderLimitLines(session, sender, email) {
  const { guest } = sender;
  const workspace = sessionWorkspace(session);
  const account = (workspace === "jype" && jypeEmailForSlug(guest?.slug)) || email;
  // What the prompt says only when the account is not the operator's.
  const open = new Set(systemPrompt(YAN_EMAIL, { workspace }).split("\n"));
  const caller = guestCallerLines(guest, guestPlace(session));
  // The caller rules say the same as CHROME_HINT.
  if (caller.length) open.add(CHROME_HINT);
  const own = systemPrompt(account, { workspace, callerRules: caller.length > 0 })
    .split("\n")
    .filter((line) => !open.has(line) && !/^(Signed-in user|You are )/.test(line));
  return [
    ...caller,
    ...own,
    CURRENT_RANK_LINE,
    ...(session.teamsOrigin || session.place === "teams" ? [TEAMS_EXTRA_RULES] : []),
  ];
}

/**
 * Sanitize optional client UI context (web route / iOS client tag).
 * @param {unknown} raw
 */
export function normalizeUiContext(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  /** @type {Record<string, unknown>} */
  const out = {};
  const str = (key, max = 200) => {
    if (src[key] == null) return;
    const v = String(src[key]).trim();
    if (v) out[key] = v.slice(0, max);
  };
  str("client", 40);
  str("path", 300);
  str("view", 40);
  str("workspace", 16);
  str("classId", 120);
  str("className", 160);
  str("period", 8);
  str("projectId", 120);
  str("projectName", 160);
  str("todoId", 200);
  str("todoName", 200);
  str("tag", 8);
  str("dateId", 200);
  str("dateName", 200);
  str("date", 32);
  str("capsuleId", 120);
  str("capsuleTitle", 240);
  str("capsuleCategory", 40);
  str("capsuleBody", 4000);
  str("capsuleCitations", 2500);
  str("title", 200);
  str("site", 24);
  str("screen", 4000);
  str("brainPage", 40);
  str("brainPageTitle", 80);
  str("brainParam", 200);
  str("voiceUtteranceId", 80);
  str("cardId", 200);
  str("cardLabel", 200);
  str("cardType", 40);
  str("cardSummary", 2500);
  str("cardFacts", 2000);
  str("caseId", 200);
  str("caseName", 200);
  str("caseSide", 8);
  str("dueDate", 32);
  str("dueTime", 16);
  str("time", 16);
  str("description", 800);
  str("fileNames", 800);
  str("writePage", 80);
  str("mapLat", 24);
  str("mapLng", 24);
  str("mapZoom", 16);
  str("mapWest", 24);
  str("mapSouth", 24);
  str("mapEast", 24);
  str("mapNorth", 24);
  str("mapPlaces", 800);
  str("mapGlobe", 8);
  if (typeof src.cardExpanded === "boolean") out.cardExpanded = src.cardExpanded;
  if (typeof src.done === "boolean") out.done = src.done;
  if (typeof src.freePeriod === "boolean") out.freePeriod = src.freePeriod;
  const phoneLocation = parseLocationPayload(src.phoneLocation);
  if (phoneLocation) out.phoneLocation = phoneLocation;
  return Object.keys(out).length ? out : null;
}

/**
 * The web page a message was sent from, to keep with its error. A resumed
 * message is still about that page. The apps send their own screen each time.
 * @param {unknown} raw
 */
function sentPage(raw) {
  const ui = normalizeUiContext(raw);
  return ui?.client === "web" ? ui : null;
}

/**
 * @param {object|null} nowContext
 * @param {Record<string, unknown>|null} uiContext
 * @param {string} [appendix]
 */
export function formatLiveContextBlock(nowContext, uiContext, appendix = "") {
  const s = liveContextSections(nowContext, uiContext, appendix);
  const lines = [LIVE_CONTEXT_HEADER];
  for (const part of [s.clock, s.schedule, s.client]) {
    if (part) lines.push(part);
  }
  if (s.appendix) lines.push("", s.appendix);
  return lines.join("\n");
}

const LIVE_CONTEXT_HEADER = "Live context (authoritative for this turn — use fully):";

/**
 * Due, description, and file names already on a class, project, todo, or date.
 * @param {string[]} lines
 * @param {Record<string, unknown>} ui
 */
function appendObjectClip(lines, ui) {
  const dueDate = String(ui.dueDate || "").trim();
  const dueTime = String(ui.dueTime || "").trim();
  if (dueDate || dueTime) {
    lines.push(`- Due: ${[dueDate, dueTime].filter(Boolean).join(" ")}`);
  }
  const desc = String(ui.description || "").trim();
  if (desc) {
    lines.push("- On screen:");
    lines.push(desc);
  }
  const files = String(ui.fileNames || "").trim();
  if (files) {
    lines.push("- Files:");
    lines.push(files);
  }
}

/**
 * Bucket the camera so a small pan does not rewrite the screen block.
 * @param {number} lat
 * @param {number} lng
 * @param {number} zoom
 */
function quantizeMapCamera(lat, lng, zoom) {
  const z = Math.round(zoom * 10) / 10;
  const step = z < 6 ? 1 : z < 10 ? 0.1 : 0.01;
  const place = (n) => {
    const q = Math.round(n / step) * step;
    if (step >= 1) return String(q);
    if (step >= 0.1) return q.toFixed(1);
    return q.toFixed(2);
  };
  return { lat: place(lat), lng: place(lng), zoom: z.toFixed(1) };
}

/**
 * @param {Record<string, unknown>} ui
 * @returns {{ id: string, name: string }[]}
 */
function parseMapPlaces(ui) {
  return String(ui.mapPlaces || "")
    .split("\n")
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab < 0) return null;
      const id = line.slice(0, tab).trim();
      const name = line.slice(tab + 1).trim();
      if (!id || !name) return null;
      return { id, name };
    })
    .filter((row) => row)
    .slice(0, 8);
}

/**
 * @param {Record<string, unknown>} ui
 * @param {number} zoom
 */
function mapViewIsGlobe(ui, zoom) {
  if (String(ui.mapGlobe || "") === "yes" || zoom < 2) return true;
  const west = Number(ui.mapWest);
  const east = Number(ui.mapEast);
  const south = Number(ui.mapSouth);
  const north = Number(ui.mapNorth);
  if (![west, east, south, north].every((n) => Number.isFinite(n))) return false;
  const lngSpan = east >= west ? east - west : east - west + 360;
  return lngSpan > 300 || Math.abs(north - south) > 150;
}

/**
 * Camera and selected card are separate. A house can stay open while the map sits somewhere else.
 * @param {Record<string, unknown>} ui
 * @returns {string[]}
 */
function formatMapCamera(ui) {
  const lat = Number(ui.mapLat);
  const lng = Number(ui.mapLng);
  const zoom = Number(ui.mapZoom);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(zoom)) return [];
  const q = quantizeMapCamera(lat, lng, zoom);
  /** @type {string[]} */
  const lines = [];
  if (mapViewIsGlobe(ui, zoom)) {
    lines.push(`- Map camera: whole globe. Center ${q.lat}, ${q.lng}, zoom ${q.zoom}.`);
  } else {
    const places = parseMapPlaces(ui);
    const names = places.map((p) => p.name);
    lines.push(
      `- Map camera: center ${q.lat}, ${q.lng}, zoom ${q.zoom}. Saved places in view: ${names.length ? names.join(", ") : "none"}.`
    );
    const cardId = String(ui.cardId || "").trim();
    const cardType = String(ui.cardType || "").trim();
    const selectedPlace = cardType === "place" || cardId.startsWith("places/");
    if (selectedPlace && cardId && !places.some((p) => p.id === cardId)) {
      lines.push("- The selected card is outside this camera.");
    }
  }
  lines.push("- The map camera and the selected card are separate.");
  return lines;
}

/**
 * Live context split so later turns in a thread can send only what changed.
 * clock is tiny and always sent; the rest are compared with the last turn.
 * @param {object|null} nowContext
 * @param {Record<string, unknown>|null} uiContext
 * @param {string} [appendix]
 * @returns {{ clock: string, schedule: string, client: string, appendix: string }}
 */
export function liveContextSections(nowContext, uiContext, appendix = "") {
  /** @type {string[]} */
  let lines = [];
  let clock = "";
  let schedule = "";

  if (nowContext) {
    clock = `Schedule clock: ${nowContext.dateKey} ${nowContext.localTime} (${nowContext.timezone}).`;
    lines.push(
      `School day today: ${nowContext.isSchoolDay ? "yes" : "no"}.`,
      "Classes are in person. Say in a class, never class meeting."
    );
    if (nowContext.inClass && nowContext.currentClass) {
      const c = nowContext.currentClass;
      lines.push(
        `IN CLASS NOW: ${c.name} (period ${c.period}, ${c.start}–${c.end}, id ${c.classId}). Default new work to this class unless the user says otherwise.`
      );
    } else if (nowContext.inFreePeriod && nowContext.currentClass) {
      const c = nowContext.currentClass;
      lines.push(
        `IN FREE PERIOD NOW: period ${c.period} (${c.start}–${c.end}, id ${c.classId}).`
      );
    } else if (nowContext.currentClass) {
      const c = nowContext.currentClass;
      lines.push(
        `HEADING TO CLASS: ${c.name} (period ${c.period}, ${c.start}–${c.end}, id ${c.classId}). Not in the room yet.`
      );
    } else {
      lines.push("Not currently in a class.");
      if (nowContext.nextClass) {
        const n = nowContext.nextClass;
        lines.push(
          `Next today: ${n.name} period ${n.period} at ${n.start} (id ${n.classId}).`
        );
      }
      if (nowContext.previousClass) {
        const p = nowContext.previousClass;
        lines.push(
          `Previous today: ${p.name} period ${p.period} ended ${p.end} (id ${p.classId}).`
        );
      }
    }
    lines.push(
      `The rest of today and the weekly schedule are not in this prompt. Read ${PERSONAL_SKILL_PATHS.schedule} when you need another class or the week.`
    );
  } else {
    lines.push(
      `Schedule clock unavailable — Read ${PERSONAL_SKILL_PATHS.schedule} if you need bells or today's classes.`
    );
  }
  schedule = lines.join("\n");
  lines = [];

  if (uiContext) {
    lines.push("Client page / screen:");
    const view = String(uiContext.view || "");
    const client = String(uiContext.client || "unknown");
    lines.push(`- client: ${client}`);
    if (uiContext.path) lines.push(`- path: ${uiContext.path}`);
    if (view === "home") {
      lines.push("- Viewing Home home (TODO / Classes / Dates / Projects panels).");
    } else if (view === "class") {
      lines.push(
        `- Viewing expanded CLASS: ${uiContext.className || uiContext.classId || "?"}` +
          (uiContext.period ? ` (period ${uiContext.period})` : "") +
          (uiContext.classId ? ` [id ${uiContext.classId}]` : "")
      );
      lines.push(
        "- Prefer this class for creates/edits unless the user clearly means another."
      );
      appendObjectClip(lines, uiContext);
    } else if (view === "project") {
      lines.push(
        `- Viewing expanded PROJECT: ${uiContext.projectName || uiContext.projectId || "?"}` +
          (uiContext.projectId ? ` [id ${uiContext.projectId}]` : "")
      );
      lines.push(
        "- Prefer this project for creates/edits unless the user clearly means another. Projects are not schedule classes (no period / no school time)."
      );
      appendObjectClip(lines, uiContext);
    } else if (view === "todo") {
      lines.push(
        `- Viewing TODO/assignment detail: ${uiContext.todoName || uiContext.todoId || "?"}` +
          (uiContext.tag ? ` [${uiContext.tag}]` : "") +
          (uiContext.done === true
            ? " (done)"
            : uiContext.done === false
              ? " (open)"
              : "")
      );
      if (uiContext.projectId || uiContext.projectName) {
        lines.push(
          `- Parent project: ${uiContext.projectName || ""}${uiContext.projectId ? ` [id ${uiContext.projectId}]` : ""}`.trim()
        );
      } else if (uiContext.classId || uiContext.className) {
        lines.push(
          `- Parent class: ${uiContext.className || ""}${uiContext.classId ? ` [id ${uiContext.classId}]` : ""}`.trim()
        );
      } else {
        lines.push("- Parent: user-level (no class / project).");
      }
      if (uiContext.todoId) lines.push(`- todoId: ${uiContext.todoId}`);
      lines.push(
        "- Prefer this todo as the edit target unless the user names another."
      );
      appendObjectClip(lines, uiContext);
    } else if (view === "capsule") {
      lines.push(
        `- Viewing Daily Briefing news story: ${uiContext.capsuleTitle || uiContext.capsuleId || "?"}`
      );
      if (uiContext.capsuleId) lines.push(`- capsuleId: ${uiContext.capsuleId}`);
      if (uiContext.todoId) {
        lines.push(
          `- Parent briefing todo: ${uiContext.todoName || ""} [id ${uiContext.todoId}]`.trim()
        );
      }
      if (uiContext.capsuleCategory) {
        lines.push(`- Category: ${uiContext.capsuleCategory}`);
      }
      if (uiContext.capsuleBody) {
        lines.push("- Story (full text on screen; you already have it):");
        lines.push(String(uiContext.capsuleBody));
      }
      if (uiContext.capsuleCitations) {
        lines.push("- Citations for this story:");
        lines.push(String(uiContext.capsuleCitations));
      }
      lines.push(
        "- This is the story the user is looking at. Answer follow-ups from this text. Web search is OK for more detail. Do not ask them to paste it."
      );
    } else if (view === "date") {
      const when = [
        uiContext.date ? `on ${uiContext.date}` : "",
        uiContext.time ? `at ${uiContext.time}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(
        `- Viewing important DATE detail: ${uiContext.dateName || uiContext.dateId || "?"}` +
          (when ? ` ${when}` : "")
      );
      if (uiContext.projectId || uiContext.projectName) {
        lines.push(
          `- Parent project: ${uiContext.projectName || ""}${uiContext.projectId ? ` [id ${uiContext.projectId}]` : ""}`.trim()
        );
      } else if (uiContext.classId || uiContext.className) {
        lines.push(
          `- Parent class: ${uiContext.className || ""}${uiContext.classId ? ` [id ${uiContext.classId}]` : ""}`.trim()
        );
      }
      if (uiContext.dateId) lines.push(`- dateId: ${uiContext.dateId}`);
      appendObjectClip(lines, uiContext);
    } else if (view === "case") {
      const sideRaw = String(uiContext.caseSide || "").toLowerCase();
      const side = sideRaw === "neg" ? "Neg" : sideRaw === "aff" ? "Aff" : "";
      lines.push(
        `- Viewing debate CASE: ${uiContext.caseName || uiContext.caseId || "?"}` +
          (side ? ` (${side})` : "") +
          (uiContext.caseId ? ` [id ${uiContext.caseId}]` : "")
      );
      if (uiContext.projectId || uiContext.projectName) {
        lines.push(
          `- Parent project: ${uiContext.projectName || ""}${uiContext.projectId ? ` [id ${uiContext.projectId}]` : ""}`.trim()
        );
      }
      lines.push(
        "- Prefer this case and this side unless the user names another."
      );
    } else if (view === "write") {
      lines.push(
        `- Viewing Write page: ${uiContext.title || uiContext.writePage || "?"}`
      );
      if (uiContext.writePage) lines.push(`- writePage: ${uiContext.writePage}`);
    } else if (view === "usage" || view === "dashboard") {
      lines.push(
        `- Called from the ${view} site. Same Personal Agent and the same chat history as home. This turn was started from ${view}.`
      );
      lines.push(
        view === "usage"
          ? "- The lines below are this usage page right now: range, filters, and any thread card that is open."
          : "- The lines below are this dashboard page right now. One page: Actions, Scheduled agents, the agent graph, and the chat log."
      );
      const screen = String(uiContext.screen || "").trim();
      if (screen) {
        lines.push("- What is on screen:");
        lines.push(screen);
      }
    } else if (view === "brain") {
      const page = String(uiContext.brainPage || "hub");
      const title = String(uiContext.brainPageTitle || (page === "hub" ? "Hub" : page));
      if (page === "hub") {
        lines.push("- Viewing the Brain hub. The category city is on screen.");
      } else {
        lines.push(`- Viewing Brain subpage: ${title}.`);
      }
      const cardId = String(uiContext.cardId || "").trim();
      const param = String(uiContext.brainParam || "").trim();
      if (param && !cardId) lines.push(`- Subpage focus: ${param}`);
      if (cardId) {
        const label = uiContext.cardLabel || cardId;
        const type = uiContext.cardType ? ` (${uiContext.cardType})` : "";
        const wide = uiContext.cardExpanded ? ", expanded sheet" : "";
        lines.push(`- Card pulled up: ${label}${type} [id ${cardId}]${wide}.`);
        if (uiContext.cardSummary) {
          lines.push("- Card summary (text on the card):");
          lines.push(String(uiContext.cardSummary));
        }
        if (uiContext.cardFacts) {
          lines.push("- Card fields:");
          lines.push(String(uiContext.cardFacts));
        }
        lines.push(
          "- This is the card the user has open. Answer about this entity from it. For a person, pull the entity card when you need the full file."
        );
      } else {
        lines.push("- Card: none.");
      }
      lines.push(...formatMapCamera(uiContext));
    } else if (view) {
      lines.push(`- view: ${view}`);
    }
    if (uiContext.title && !view) lines.push(`- title: ${uiContext.title}`);
    if (HOME_VIEWS.has(view)) {
      lines.push(
        `- Before creating or editing dashboard objects, Read ${PERSONAL_SKILL_PATHS.homeDashboard}.`
      );
      lines.push(
        `- Class schedule: Read ${PERSONAL_SKILL_PATHS.schedule} if you need it.`
      );
    }
    if (view === "capsule") {
      lines.push(
        `- News source / thumbs rules: Read ${PERSONAL_SKILL_PATHS.news} if you need them.`
      );
    }
  }

  return {
    clock,
    schedule,
    client: lines.join("\n"),
    appendix: String(appendix || "").trim(),
  };
}

/**
 * Full prompt on the first send to an Agent; later sends to that same Agent
 * carry only the clock, live sections that changed, and the turn itself.
 * Stable text comes first so the provider prompt cache keeps hitting.
 * @param {{
 *   system: string,
 *   channel: string,
 *   live: { clock: string, schedule: string, client: string, appendix: string },
 *   turn: string,
 *   rules?: string,
 *   said?: string,
 *   before?: string,
 * }} plan rules: what holds the sender back, sent once to each agent. said: see senderSection.
 *   before: goes above the turn
 * @param {{ agent: unknown, system: string, channel: string, live: Record<string, string> }|null} last
 * @param {unknown} agent
 * @returns {{ text: string, full: boolean, sent: { agent: unknown, system: string, channel: string, live: Record<string, string> } }}
 */
export function composeTurnPrompt(plan, last, agent) {
  const sent = {
    agent,
    system: plan.system,
    channel: plan.channel,
    live: { ...plan.live },
    rules: /** @type {string[]} */ ([]),
  };
  const full =
    !last || !agent || last.agent !== agent || last.system !== plan.system;
  const channelSent = full || (!plan.verbatim && plan.channel !== last.channel);
  if (!full) sent.rules.push(...(last.rules || []));
  const newRules = plan.rules && !sent.rules.includes(plan.rules) ? plan.rules : "";
  if (newRules) sent.rules.push(newRules);
  // The Teams and iMessage blocks already hold them.
  const rules = newRules && !(channelSent && plan.channel.includes(newRules)) ? `${newRules}\n\n` : "";
  const before = plan.before ? `${plan.before}\n\n` : "";
  const turn = `${rules}${before}${withSenderLines(plan.turn, plan.said)}`;
  if (plan.verbatim && !full) {
    return { text: turn, full: false, sent };
  }
  if (full) {
    const parts = [plan.system, ""];
    if (plan.channel) parts.push(plan.channel, "");
    const s = plan.live;
    const block = [LIVE_CONTEXT_HEADER];
    for (const part of [s.clock, s.schedule, s.client]) {
      if (part) block.push(part);
    }
    if (s.appendix) block.push("", s.appendix);
    parts.push(block.join("\n"), "", turn);
    return { text: parts.join("\n"), full: true, sent };
  }

  /** @type {string[]} */
  const changed = [];
  if (plan.channel !== last.channel && plan.channel) changed.push(plan.channel);
  const prev = last.live || {};
  const scheduleNow = String(plan.live.schedule || "");
  if (scheduleNow !== String(prev.schedule || "")) {
    changed.push("Class-now replaced. Earlier class-now lines are stale.");
    changed.push(scheduleNow || "Class-now: none this turn.");
  }
  const clientNow = String(plan.live.client || "");
  if (clientNow !== String(prev.client || "")) {
    changed.push(
      "Open screen replaced. Earlier Client page / screen lines are stale."
    );
    changed.push(clientNow || "Client page / screen: none this turn.");
  }
  const appendixNow = String(plan.live.appendix || "");
  if (appendixNow !== String(prev.appendix || "")) {
    changed.push(
      "Calendar and Canvas replaced. Earlier calendar and Canvas lines are stale."
    );
    changed.push(appendixNow || "Calendar and Canvas: none this turn.");
  }
  const head = changed.length
    ? "Live context update (only what changed since your last turn):"
    : "Live context unchanged since your last turn except the clock.";
  const block = [head];
  if (plan.live.clock) block.push(plan.live.clock);
  for (const part of changed) block.push(part);
  return { text: `${block.join("\n")}\n\n${turn}`, full: false, sent };
}

/**
 * Yan-only Calendar + Canvas live lines.
 * @param {string} email
 * @param {string} [timeZone]
 */
export async function buildYanLiveAppendix(email, timeZone) {
  if (!isFullAccessEmail(email)) return "";
  /** @type {string[]} */
  const lines = [];
  try {
    const cal = await formatCalendarLiveLines({
      timeZone: timeZone || "America/Los_Angeles",
    });
    if (Array.isArray(cal) && cal.length) lines.push(...cal);
  } catch (err) {
    console.error("[personal-agent] calendar live", err);
  }
  try {
    const canvas = await formatCanvasLiveLine();
    if (canvas) lines.push(canvas);
  } catch (err) {
    console.error("[personal-agent] canvas live", err);
  }
  return lines.join("\n");
}

/**
 * @param {string} name
 */
function sanitizeFilename(name) {
  const base = basename(String(name || "file").replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[^\w.\- ()[\]]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned || "file";
}

/**
 * @param {string} mimeType
 * @param {string} filename
 */
function guessMime(mimeType, filename) {
  const mt = String(mimeType || "")
    .trim()
    .toLowerCase();
  if (mt && mt !== "application/octet-stream") return mt;
  const ext = extname(filename).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".pdf") return "application/pdf";
  return mt || "application/octet-stream";
}

/**
 * @param {string} name
 * @param {number} bytes
 * @param {number} total running total including this file
 */
function checkAttachmentSize(name, bytes, total) {
  if (bytes > MAX_ATTACHMENT_BYTES) {
    const err = new Error(
      `attachment ${name} exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))}MB`
    );
    err.status = 400;
    throw err;
  }
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    const err = new Error(
      `attachments total size exceeds ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))}MB`
    );
    err.status = 400;
    throw err;
  }
}

/**
 * Inline base64 attachments plus files already on disk. Limits apply to both combined.
 * @param {unknown} raw
 * @param {AttachmentSource[]} [sources]
 * @returns {AttachmentInput[]}
 */
export function normalizeAttachments(raw, sources = []) {
  const inline = Array.isArray(raw) ? raw : [];
  const onDisk = Array.isArray(sources) ? sources : [];
  if (!inline.length && !onDisk.length) return [];
  if (inline.length + onDisk.length > MAX_ATTACHMENTS) {
    const err = new Error(`at most ${MAX_ATTACHMENTS} attachments`);
    err.status = 400;
    throw err;
  }
  /** @type {AttachmentInput[]} */
  const out = [];
  let total = 0;
  for (const item of inline) {
    if (!item || typeof item !== "object") continue;
    const name = sanitizeFilename(
      /** @type {{ name?: string, filename?: string }} */ (item).name ||
        /** @type {{ filename?: string }} */ (item).filename ||
        "file"
    );
    const dataRaw = String(
      /** @type {{ data?: string, content?: string }} */ (item).data ||
        /** @type {{ content?: string }} */ (item).content ||
        ""
    ).trim();
    if (!dataRaw) {
      const err = new Error(`attachment ${name} missing data`);
      err.status = 400;
      throw err;
    }
    // Allow data-URL prefix
    const b64 = dataRaw.includes(",")
      ? dataRaw.slice(dataRaw.indexOf(",") + 1)
      : dataRaw;
    let buf;
    try {
      buf = Buffer.from(b64, "base64");
    } catch {
      const err = new Error(`attachment ${name} is not valid base64`);
      err.status = 400;
      throw err;
    }
    if (!buf.length) {
      const err = new Error(`attachment ${name} is empty`);
      err.status = 400;
      throw err;
    }
    total += buf.length;
    checkAttachmentSize(name, buf.length, total);
    const mimeType = guessMime(
      /** @type {{ mimeType?: string, type?: string }} */ (item).mimeType ||
        /** @type {{ type?: string }} */ (item).type ||
        "",
      name
    );
    out.push({
      name,
      mimeType,
      data: buf.toString("base64"),
      // keep buffer via closure for write — re-decode below is fine
    });
    // stash bytes on object for write step
    /** @type {any} */ (out[out.length - 1])._buf = buf;
  }
  for (const src of onDisk) {
    if (!src || typeof src.path !== "string" || !src.path) continue;
    const name = sanitizeFilename(src.name || basename(src.path));
    const bytes = Number(src.size) || 0;
    if (bytes <= 0) continue;
    total += bytes;
    checkAttachmentSize(name, bytes, total);
    out.push({
      name,
      mimeType: guessMime(src.mimeType || "", name),
      sourcePath: src.path,
      bytes,
    });
  }
  return out;
}

/**
 * Stage new attachments into the session upload dir (kept until session ends).
 * @param {Session} session
 * @param {string} sessionId
 * @param {AttachmentInput[]} attachments
 * @returns {Promise<StagedFile[]>} newly staged files only
 */
async function stageAttachments(session, sessionId, attachments) {
  if (!attachments.length) return [];

  if (!session.uploadDirRel) {
    session.uploadDirRel = chatUploadDir(session.email, session.workspace, sessionId);
  }
  const dirRel = session.uploadDirRel;
  const dirAbs = dirRel.startsWith("/") ? dirRel : join(REPO_ROOT, dirRel);
  await mkdir(dirAbs, { recursive: true });

  if (!Array.isArray(session.uploads)) session.uploads = [];

  /** @type {StagedFile[]} */
  const files = [];
  const usedNames = new Set(
    session.uploads.map((f) => f.name.toLowerCase())
  );

  for (const att of attachments) {
    let name = att.name;
    if (usedNames.has(name.toLowerCase())) {
      const stem = name.replace(/(\.[^.]+)?$/, "");
      const ext = extname(name);
      let n = 2;
      while (usedNames.has(`${stem}-${n}${ext}`.toLowerCase())) n += 1;
      name = `${stem}-${n}${ext}`;
    }
    usedNames.add(name.toLowerCase());
    const absPath = join(dirAbs, name);
    let bytes;
    if (att.sourcePath) {
      // FICLONE is a free copy-on-write clone on APFS; falls back to a real copy.
      await copyFile(att.sourcePath, absPath, fsConstants.COPYFILE_FICLONE);
      bytes = Number(att.bytes) || 0;
    } else {
      const buf =
        /** @type {any} */ (att)._buf || Buffer.from(att.data || "", "base64");
      await writeFile(absPath, buf);
      bytes = buf.length;
    }
    const mimeType = guessMime(att.mimeType || "", name);
    /** @type {StagedFile} */
    const staged = {
      name,
      mimeType,
      relPath: `${dirRel}/${name}`,
      absPath,
      bytes,
      isImage: IMAGE_MIME.has(mimeType),
    };
    files.push(staged);
    session.uploads.push(staged);
  }

  return files;
}

function specForModelLock(modelLock) {
  const lock = String(modelLock || "");
  const choice = choiceFromLock(lock);
  if (choice) return specForChoice(choice);
  if (lock === WRITE_MODEL_LOCK || lock === "opus" || lock === "grok" || lock === "grok-fast") {
    return copyModelSpec(OPUS_56_HIGH_SPEC);
  }
  if (lock === "sonnet" || lock === "agent+") return copyModelSpec(GUEST_SONNET_SPEC);
  if (lock === "agent") return copyModelSpec(GUEST_HAIKU_SPEC);
  if (lock === "agent!") return mentionModelSpec("agent!");
  if (lock === "agent$") return mentionModelSpec("agent$");
  if (lock === "composer") return copyModelSpec(SONNET_MEDIUM_SPEC);
  return null;
}

/** Mention create options. The command picks the Claude model. */
function mentionAgentCreateOpts(_guest, _workspace, _platform, command) {
  const model = mentionModelSpec(command || "agent");
  return {
    model,
    fallbackModel: copyModelSpec(GUEST_HAIKU_SPEC),
  };
}

export function guestTurnModelSpec(session, hasSessionFiles) {
  if (isWriteSession(session)) return copyModelSpec(WRITE_MODEL_SPEC);
  if (session.voiceModelSpec?.id) {
    return remapStoredModelSpec(copyModelSpec(session.voiceModelSpec));
  }
  if (session.voiceMode) return copyModelSpec(VOICE_LIVE_MODEL_SPEC);
  // After a restart a voice thread has only its saved pick.
  const kept = session.voiceHistory === "thread" ? session.modelChoices?.[session.email] : null;
  if (kept) return specForChoice(kept);
  const locked = specForModelLock(session.modelLock);
  if (locked) return locked;
  if (session.forceGrok) return copyModelSpec(OPUS_56_HIGH_SPEC);
  if (session.teamsOrigin || session.teamsDeliverFinal) {
    return copyModelSpec(GUEST_HAIKU_SPEC);
  }
  const mentionFirstTurn =
    Boolean(session.imessageDeliverFinal) ||
    Boolean(session.tiktokDeliverFinal) ||
    Boolean(session.instagramDeliverFinal);
  if (mentionFirstTurn) {
    const run = guestRunModels(session.guestCaller);
    if (run.preferred) return remapStoredModelSpec(run.preferred);
    return copyModelSpec(GUEST_HAIKU_SPEC);
  }
  const picked = hasSessionFiles ? ATTACHMENT_MODEL_SPEC : DEFAULT_MODEL_SPEC;
  return remapStoredModelSpec(copyModelSpec(picked));
}

function guestTurnFallback(session) {
  return guestRunModels(session.guestCaller).fallback || copyModelSpec(GUEST_HAIKU_SPEC);
}

/**
 * @returns {Promise<any>}
 */
async function createPersonalAgent(opts = {}) {
  const preferred = opts.model || DEFAULT_MODEL_SPEC;
  const fallback = opts.fallbackModel || copyModelSpec(SONNET_MEDIUM_SPEC);
  const model = modelSelection(preferred);

  /** @type {any} */
  let agent = null;
  const outcome = await runWithModelFallback({
    prefix: "personal-agent-create",
    preferredModel: model,
    delaysMs: INTERACTIVE_MODEL_DELAYS_MS,
    fallbackModel: fallback,
    fallbackDelaysMs: INTERACTIVE_FALLBACK_DELAYS_MS,
    laterDelaysMs: [],
    run: async (currentModel) => {
      agent = await createLocalAgent({
        model: currentModel,
        cwd: REPO_ROOT,
        role: opts.role,
      });
      return { status: "finished", result: "ok" };
    },
  });
  if (!agent) {
    const err = new Error("failed to create personal agent");
    err.status = 503;
    throw err;
  }
  if (outcome.usedFallback) {
    console.warn(
      `[personal-agent] created session on ${outcome.model?.id} after preferred create failed`
    );
  }
  return agent;
}

/**
 * @param {string} email
 */
/**
 * Notebook page a Write chat is about. Ids only. Names stay out of the header.
 * @param {object|null|undefined} opts
 */
function writeTargetFromOpts(opts) {
  const page = opts?.page && typeof opts.page === "object" ? opts.page : {};
  return {
    notebookId: sanitizeWriteId(page.notebookId || opts?.notebookId),
    sectionId: sanitizeWriteId(page.sectionId || opts?.sectionId),
    pageId: sanitizeWriteId(opts?.writePage || opts?.pageId || page.pageId),
    batchId: sanitizeWriteId(opts?.writeBatch || opts?.batchId || page.batchId),
  };
}

/**
 * workspace write, origin write, or model "write" all start a Write chat.
 * model "write" is that selector, not a model id.
 * @param {object|null|undefined} opts
 */
function wantsWriteAgent(opts) {
  if (focusWorkspace(opts?.workspace) === WRITE_WORKSPACE) return true;
  if (sanitizeChatOrigin(opts?.origin) === "write") return true;
  return opts?.model === "write";
}

/**
 * The model a new app chat opens on. A choice that is used up is refused here,
 * before any agent exists. Nothing is spent until a message is sent.
 * @param {string} email
 * @param {unknown} asked
 */
async function startChoice(email, asked) {
  const found = resolveChoice({ email, asked });
  if (!found) return null;
  const choice = found.current;
  const out = { choice, spec: specForChoice(choice), asked: Boolean(found.picked), usedUp: false };
  try {
    await requireModelLeft({ email, choice });
  } catch (err) {
    if (out.asked) throw err;
    out.usedUp = true;
  }
  return out;
}

export async function startAgent(email, opts = {}) {
  const write = wantsWriteAgent(opts);
  const workspace = write ? WRITE_WORKSPACE : normalizeJypeWorkspace(opts.workspace);
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, workspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  if (write && normalized !== YAN_EMAIL) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }

  const page = write ? writeTargetFromOpts(opts) : null;
  const createOpts = { ...opts };
  if (write) {
    createOpts.model = copyModelSpec(WRITE_MODEL_SPEC);
  } else if (opts.voice || opts.voiceDesk) {
    createOpts.model = (opts.voiceDesk && opts.model) || copyModelSpec(VOICE_LIVE_MODEL_SPEC);
  } else if (workspace === "jype") {
    createOpts.model = opts.model || copyModelSpec(DEFAULT_MODEL_SPEC);
  }
  const pick = opts.app && !write ? await startChoice(normalized, opts.modelChoice) : null;
  if (pick) createOpts.model = pick.spec;
  // Used up and not asked for by name: open the chat and start no agent. The
  // first message brings a model, or is refused.
  const agent =
    opts.agent || (pick?.usedUp ? null : await createPersonalAgent(createOpts));

  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `pa-${Date.now().toString(36)}`;

  const key = focusKey(normalized, workspace);
  // Switch focus. Running / queued threads keep working in the background.
  // A voice call passes skipFocus so the website's open chat stays put.
  if (!opts.skipFocus) {
    const priorId = activeByEmail.get(key);
    if (priorId && priorId !== id) {
      await releaseFocusFrom(priorId);
    }
  }

  const starter = resolveChatStarter({
    workspace,
    email: normalized,
    starter: opts.starter,
    guest: opts.guest || opts.guestCaller,
  });
  const uploadRoot = chatUploadDir(normalized, workspace, id);

  sessions.set(id, {
    agent,
    email: normalized,
    workspace,
    starter,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    uploads: [],
    uploadDirRel: uploadRoot,
    messages: [],
    status: "idle",
    workingLabel: null,
    runPromise: null,
    turnQueue: [],
    imessageOrigin: null,
    imessageDeliverFinal: false,
    teamsOrigin: null,
    teamsDeliverFinal: false,
    tiktokOrigin: null,
    tiktokDeliverFinal: false,
    instagramOrigin: null,
    instagramDeliverFinal: false,
    guestCaller: null,
    ephemeralPinned: opts.voice === true ? false : workspace === "jype",
    voiceMode: opts.voice === true,
    voiceHistory: opts.voice === true ? "router" : "",
    ...(pick?.asked ? { modelChoices: { [normalized]: pick.choice } } : {}),
    ...(write
      ? {
          origin: "write",
          writePage: page.pageId,
          writeBatch: page.batchId,
          writeNotebook: page.notebookId,
          writeSection: page.sectionId,
          modelLock: WRITE_MODEL_LOCK,
        }
      : {}),
  });
  if (!opts.skipFocus) activeByEmail.set(key, id);

  /** @type {Record<string, unknown>} */
  const started = {
    sessionId: id,
    email: normalized,
    status: "idle",
    messages: [],
    workspace,
    ...subagentState(sessions.get(id)),
  };
  if (write) {
    started.origin = "write";
    started.writePage = page.pageId;
    started.writeBatch = page.batchId;
    started.notebookId = page.notebookId;
    started.sectionId = page.sectionId;
    started.modelLock = WRITE_MODEL_LOCK;
  }
  const session = sessions.get(id);
  chatEvents.baseline(session);
  if (opts.sync) started.rev = revisionToken(sessionRevision(session));
  return started;
}

/**
 * Chat target saved with the router so a later mail can still post
 * after the worker restarts. The old message body is not stored.
 * @param {object|null|undefined} origin
 */
function storedChannelOrigin(origin) {
  if (!origin || typeof origin !== "object") return null;
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of ["to", "chat", "chatId", "handle", "key", "chatGuid", "messageGuid", "group"]) {
    const text = String(origin[key] || "").trim().slice(0, 200);
    if (text) out[key] = text;
  }
  if (!out.to && !out.chatId) return null;
  return out;
}

/**
 * @param {Session} session
 * @param {string} platform
 * @param {Record<string, string>|null|undefined} origin
 */
function applyStoredChannelOrigin(session, platform, origin) {
  if (!session || !origin) return;
  if (platform === "teams") session.teamsOrigin = origin;
  else if (platform === "tiktok") session.tiktokOrigin = origin;
  else if (platform === "instagram") session.instagramOrigin = origin;
  else session.imessageOrigin = origin;
}

/**
 * In a DM the router's starter is the other person, also when Yan wrote the
 * mention, and a thread takes it for its title. It is only for titles. A group
 * keeps the starter it has.
 * @param {Session} router
 * @param {string} platform
 * @param {object} origin
 * @param {Parameters<typeof dmPersonName>[2]} [deps]
 */
export async function nameDmRouter(router, platform, origin, deps) {
  const name = await dmPersonName(platform, origin, deps);
  if (name) router.starter = name;
}

/**
 * One router per chat and kind. A later mention resumes it.
 * @param {'imessage'|'teams'|'tiktok'|'instagram'} platform
 * @param {object} message
 */
async function routeChannelMention(platform, message) {
  const teams = platform === "teams";
  const tiktok = platform === "tiktok";
  const instagram = platform === "instagram";
  const origin = teams
    ? normalizeTeamsOrigin(message)
    : tiktok
      ? normalizeTikTokOrigin(message)
      : instagram
        ? (await import("./instagram-mention.js")).normalizeInstagramOrigin(message)
        : normalizeIMessageOrigin(message);
  const raw = String(origin?.text || message?.text || "").trim();
  const guest = message?.guestCaller || null;
  const text = guest
    ? formatGuestUserBubble({
        name: guest.displayName,
        platform: platformLabel(platform),
        text: raw,
      })
    : raw;
  if (!origin || !text) {
    const err = new Error(
      teams
        ? "teams @agent text required"
        : tiktok
          ? "tiktok @agent text required"
          : instagram
            ? "instagram @agent text required"
            : "imessage @agent text required"
    );
    err.status = 400;
    throw err;
  }
  if (instagram && origin) {
    const threadId = instagramThreadId(origin);
    if (threadId) {
      if (!origin.to) origin.to = threadId;
      if (!origin.key) origin.key = threadId;
      if (!origin.chatId) origin.chatId = threadId;
      if (!origin.threadId) origin.threadId = threadId;
    }
  }
  const answered = await answerBlockFromChat(platform, origin, message, raw);
  if (answered) return answered;
  if (teams) await attachTeamsThreadPreview(origin);
  else if (tiktok) await attachTikTokThreadPreview(origin);
  else if (instagram) await attachInstagramThreadPreview(origin);
  else await attachIMessageThreadPreview(origin);
  const workspace = originIsJypeThread(origin) ? "jype" : "";
  const written = messageMentionCommand(raw);
  if (written === "agentg" && agentgIsOff()) {
    await deliverGuestRateLimit({
      platform,
      message: { ...message, ...origin, text: raw },
      text: AGENTG_OFF_REPLY,
    });
    await settleCharge(message.guestCharge, { answered: false });
    return { ok: true, fixed: true, text: AGENTG_OFF_REPLY };
  }
  const command = effectiveMentionCommand(raw) || "agent";
  const startEmail =
    workspace === "jype" ? jypeEmailForSlug(guest?.slug) || YAN_EMAIL : YAN_EMAIL;
  const chatId = origin.chatId || origin.threadId || origin.thread || origin.to;
  const kind = command;
  const key = routerKey(platform, chatId, kind);

  let session = null;
  let sid = "";
  if (key) {
    const row = await readRouter(key);
    if (row?.sessionId) {
      try {
        session = await hydrateAgentSession(row.sessionId, startEmail, { workspace });
      } catch (err) {
        console.error(
          "[personal-agent] router hydrate",
          err instanceof Error ? err.message : err
        );
        session = null;
      }
      if (session) sid = row.sessionId;
    }
  }
  if (!session) {
    const createOpts = mentionAgentCreateOpts(guest, workspace, platform, command);
    const started = await startAgent(startEmail, {
      ...createOpts,
      workspace,
      guest,
    });
    sid = started.sessionId;
    session = sessions.get(sid);
    if (!session) {
      const err = new Error("session not found");
      err.status = 500;
      throw err;
    }
    session.role = "router";
    session.modelLock = command;
    session.routerKey = key;
    session.ephemeralPinned = false;
    session.threadSessionIds = [];
    session.cursorAgentId = session.agent?.agentId || "";
  } else {
    unpinRouterForMention(session);
    if (session.role !== "router") session.role = "router";
    session.modelLock = command;
    if (key) session.routerKey = key;
    await ensureSessionAgent(session, guestTurnModelSpec(session, false));
  }
  const personLabel =
    channelOriginIsGroup(platform, origin) === false
      ? personLabelForHandle(getCachedPeople(), origin.chat || origin.to || "")
      : "";
  session.listTitle = routerListTitle(
    platform,
    routerTitleOrigin(platform, origin, personLabel),
    kind
  );
  session.forceListTitle = true;
  await nameDmRouter(session, platform, origin);

  if (teams) session.teamsOrigin = origin;
  else if (tiktok) session.tiktokOrigin = origin;
  else if (instagram) session.instagramOrigin = origin;
  else session.imessageOrigin = origin;
  session.teamsDeliverFinal = false;
  session.imessageDeliverFinal = false;
  session.tiktokDeliverFinal = false;
  session.instagramDeliverFinal = false;
  await registerCallingThread(origin).catch((err) => {
    console.error("[personal-agent] calling thread", err);
  });
  if (key) {
    await writeRouter(key, {
      sessionId: sid,
      cursorAgentId: session.cursorAgentId || "",
      workspace: sessionWorkspace(session) || workspace,
      email: session.email || startEmail,
      platform,
      origin: storedChannelOrigin(origin),
    });
  }
  session.guestCaller = guest;
  const person = guest ? personFromGuest(guest) : personFromEmail("");
  session.forceGrok = command === "agent+";
  const interrupt = session.status === "running";
  const speaker = guest?.displayName || "Yan";
  // The poller checked the login or phone behind it. No guest means Yan sent it.
  const from = promptSender({ email: YAN_EMAIL, guestCaller: guest, channel: true });
  return messageAgent(
    sid,
    session.email || startEmail,
    text,
    [],
    { client: platform, workspace: sessionWorkspace(session) || workspace },
    interrupt,
    {
      sender: !guest && message?.fromMe === true ? YAN_EMAIL : "",
      speaker: mentionSpeaker({ guest, fromMe: message?.fromMe, platform: platformLabel(platform) }),
      person,
      from,
      ...(message?.guestCharge ? { charges: [message.guestCharge] } : {}),
      mentionForwardText: formatGuestUserBubble({
        name: speaker,
        platform: platformLabel(platform),
        text: raw,
      }),
    }
  );
}

/**
 * "@agent+ continue" or "@agent+ stop" in a chat where a safeguard stopped
 * something. The newest one that is this person's takes it. Anything else, or
 * nothing to answer, is a mention like any other.
 * @param {'imessage'|'teams'|'tiktok'|'instagram'} platform
 * @param {any} origin
 * @param {any} message
 * @param {string} raw
 */
async function answerBlockFromChat(platform, origin, message, raw) {
  const answer = blockAnswer(raw);
  if (!answer) return null;
  const guest = message?.guestCaller || null;
  const workspace = originIsJypeThread(origin) ? "jype" : "";
  const email = workspace ? jypeEmailForSlug(guest?.slug) || YAN_EMAIL : YAN_EMAIL;
  const from = promptSender({ email: YAN_EMAIL, guestCaller: guest, channel: true });
  const here = replyChat(/** @type {any} */ ({ [`${platform}Origin`]: origin }));
  // After a restart a chat is only on disk.
  const files = await listChatHistoryFiles({ email, workspace }).catch((err) => {
    console.error("[personal-agent] blocked chats", err instanceof Error ? err.message : err);
    return [];
  });
  for (const file of files) {
    if (file.needsAnswer && file.channelKind === platform) await hydrateAgentSession(file.sessionId, email, { workspace });
  }
  /** @type {{ sid: string, session: Session, mark: BlockMark, at: string }[]} */
  const open = [];
  for (const [sid, session] of sessions) {
    if (replyChat(session) !== here) continue;
    for (const { blocked, at = "" } of session.messages || []) {
      if (blockIsOpen(blocked) && blocked.owed && mayAnswerBlock(blocked, session, from)) open.push({ sid, session, mark: blocked, at });
    }
  }
  const [newest] = open.sort((a, b) => b.at.localeCompare(a.at));
  if (!newest) return null;
  const { sid, session, mark } = newest;
  const charge = message.guestCharge;
  const sent = await messageAgent(sid, session.email, "", [], { client: platform, workspace: sessionWorkspace(session) }, false, {
    block: { id: mark.id, answer, from },
    ...(charge && answer === "continue" ? { charges: [charge] } : {}),
  });
  if (answer === "continue") return sent;
  await deliverGuestRateLimit({ platform, message: { ...message, ...origin, text: raw }, text: STOPPED_REPLY });
  await settleCharge(charge, { answered: false });
  return { ok: true, fixed: true, text: STOPPED_REPLY };
}

/**
 * New Personal Agent thread whose first user message is an iMessage that
 * mentioned @agent. Listed in the app/website for 10 minutes after the
 * reply finishes, then dropped unless Yan continues from web or iOS.
 * Later mentions in the same chat resume the router.
 * @param {object} message
 */
export async function startAgentFromIMessageMention(message) {
  return routeChannelMention("imessage", message);
}

/**
 * TikTok @agent or @agentg. One router per chat id and kind.
 * A later mention in that DM or group resumes it. The thread sends.
 * @param {object} message
 */
export async function startAgentFromTikTokMention(message) {
  return routeChannelMention("tiktok", message);
}

/**
 * Instagram @agent or @agentg. One router per thread id and kind.
 * A later mention in that DM or group resumes it. The thread sends.
 * @param {object} message
 */
export async function startAgentFromInstagramMention(message) {
  return routeChannelMention("instagram", message);
}

/**
 * Recent TikTok lines for the router. A failed read is logged.
 * The mention still starts.
 * @param {object} origin
 */
async function attachTikTokThreadPreview(origin) {
  const conversationId = String(origin?.chatId || origin?.to || "").trim();
  const sourceId = String(origin?.key || "").trim();
  if (!origin || !conversationId || origin.threadPreview) return;
  try {
    const rows = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 8000);
      import("./tiktok-read.js")
        .then(({ threadMessages }) => threadMessages({ conversationId, sourceId }))
        .then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
    });
    const list = Array.isArray(rows) ? rows : rows?.messages;
    const preview = formatTikTokThreadPreview(list);
    if (preview) origin.threadPreview = preview;
  } catch (err) {
    console.error(
      "[personal-agent] tiktok thread preview",
      err instanceof Error ? err.message : err
    );
  }
}

function instagramThreadId(origin) {
  return String(
    origin?.to || origin?.key || origin?.threadId || origin?.thread || origin?.chatId || ""
  ).trim();
}

/**
 * Recent Instagram lines for the router. A failed read is logged.
 * The mention still starts.
 * @param {object} origin
 */
async function attachInstagramThreadPreview(origin) {
  const threadId = instagramThreadId(origin);
  if (!origin || !threadId || origin.threadPreview) return;
  try {
    const rows = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 8000);
      import("./instagram-read.js")
        .then(({ threadMessages }) => threadMessages({ threadId }))
        .then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
    });
    const { formatInstagramThreadPreview } = await import("./instagram-mention.js");
    const list = Array.isArray(rows) ? rows : rows?.messages;
    const preview = formatInstagramThreadPreview(list);
    if (preview) origin.threadPreview = preview;
  } catch (err) {
    console.error(
      "[personal-agent] instagram thread preview",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Recent iMessage lines for the router. The thread still reads the
 * thread itself. A chat id keeps this to that chat, so a phone number
 * does not pull the same person out of other groups.
 * @param {object} origin
 */
async function attachIMessageThreadPreview(origin) {
  const chatId = String(origin?.chatId || "").trim();
  const person = String(
    chatId || origin?.handle || origin?.chat || origin?.to || ""
  ).trim();
  if (!origin || person.length < 2 || origin.threadPreview) return;
  try {
    const rows = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 8000);
      recentThread(person, {
        limit: chatId ? 16 : 80,
        previewStills: 0,
        ...(chatId ? { chatId } : {}),
      }).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
    });
    const preview = formatIMessageThreadPreview(messagesInOriginChat(rows, origin));
    if (preview) origin.threadPreview = preview;
  } catch (err) {
    console.error(
      "[personal-agent] imessage thread preview",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The Nov 5 agent worker writes a big shell result to a file. An agent reads
 * the start of that file, which is the people card, and answers before it
 * sees the thread. Put the recent messages in the prompt first.
 * @param {object} origin
 */
async function attachTeamsThreadPreview(origin) {
  const chatId = String(origin?.chatId || origin?.to || "").trim();
  if (!chatId || origin.threadPreview) return;
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 8000);
      runSchoolTeams(["thread", "--chat", chatId, "--limit", "16"]).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
    });
    const preview = formatTeamsThreadPreview(result?.messages);
    if (preview) origin.threadPreview = preview;
  } catch (err) {
    console.error(
      "[personal-agent] teams thread preview",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * New Personal Agent thread whose first user message is a Teams chat that
 * mentioned @agent. Same 10-minute UI hide as iMessage @agent unless Yan
 * continues from web or iOS.
 * Later mentions in the same chat resume the router.
 * @param {object} message
 */
export async function startAgentFromTeamsMention(message) {
  return routeChannelMention("teams", message);
}

/** This person's chats whose scheduled run is under way. @param {string} email */
function scheduledRunIds(email) {
  return new Set([...sessions].filter(([, row]) => row.scheduledKickoff && row.email === email).map(([sid]) => sid));
}

/**
 * List this user's persisted threads. Enqueues untitled files for titles.
 * @param {string} email
 */
export async function listAgentChats(email, opts = {}) {
  const workspace = normalizeJypeWorkspace(opts.workspace);
  const origin = sanitizeChatOrigin(opts.origin);
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, workspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const workingIds = new Set();
  for (const [sid, session] of sessions) {
    if (!showsWork(session)) continue;
    if (workspace === "jype") {
      if (sessionWorkspace(session) === "jype") workingIds.add(sid);
      continue;
    }
    if (session?.email === normalized && sessionWorkspace(session) !== "jype") {
      workingIds.add(sid);
    }
  }
  const chats = await listChatHistory({
    email: normalized,
    workingIds,
    scheduledIds: scheduledRunIds(normalized),
    frequentIds: await frequentCheckIds({ root: opts.root }),
    onLeaves: (sid, at) => armScheduledLeave(normalized, sid, at),
    workspace,
    origin,
    root: opts.root,
  });
  for (const row of chats) {
    if (
      row?.sessionId &&
      (!row.title || isStubChatTitle(row.title, row.preview, row.starter))
    ) {
      enqueueChatTitle({
        email: normalized,
        sessionId: row.sessionId,
        workspace,
        ...(opts.root ? { root: opts.root } : {}),
      });
    }
  }
  const focus = origin === "write" ? WRITE_WORKSPACE : workspace;
  /** @type {Record<string, unknown>} */
  const listed = {
    ok: true,
    sessionId: activeByEmail.get(focusKey(normalized, focus)) || null,
    workspace,
    chats: applyChatWorkingStatus(chats, workingIds),
  };
  if (origin) listed.origin = origin;
  return listed;
}

/**
 * Mark a thread as read for the history unread dot.
 * @param {unknown} sessionId
 * @param {string} email
 */
export async function markAgentChatRead(sessionId, email, opts = {}) {
  const workspace = normalizeJypeWorkspace(opts.workspace);
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, workspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const sid = sanitizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("sessionId required");
    err.status = 400;
    throw err;
  }
  const lastRead = await markChatHistoryRead({
    email: normalized,
    sessionId: sid,
    workspace,
  });
  notifyHomeClients(normalized, "change", {
    source: "agent",
    sessionId: sid,
    status: "read",
    ...(workspace ? { workspace } : {}),
  });
  return { ok: true, sessionId: sid, lastRead };
}

/**
 * Someone looks at a subagent. The chat they came from stays the active one.
 * @param {string} sid
 * @param {string} email
 * @param {string} workspace
 * @param {{ sync?: any, root?: string }} opts
 */
async function openSubagent(sid, email, workspace, opts) {
  const session = await hydrateAgentSession(sid, email, { workspace, root: opts.root });
  if (!session) throw Object.assign(new Error("session not found"), { status: 404 });
  if (!canAccessSession(session, email)) throw Object.assign(new Error("forbidden"), { status: 403 });
  session.lastUsedAt = Date.now();
  await nameParent(session);
  return getAgentState(sid, email, { workspace, ...(opts.sync ? { sync: opts.sync } : {}) });
}

/**
 * Hydrate a persisted thread as the live session so the user can continue it.
 * @param {string} sessionId
 * @param {string} email
 */
export async function resumeAgent(sessionId, email, opts = {}) {
  const callerFocus = focusWorkspace(opts.workspace);
  const fileWorkspace =
    callerFocus === WRITE_WORKSPACE ? "" : normalizeJypeWorkspace(opts.workspace);
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, fileWorkspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const sid = sanitizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("sessionId required");
    err.status = 400;
    throw err;
  }

  if (isSubagentId(sid)) return openSubagent(sid, normalized, fileWorkspace, opts);
  const live = sessions.get(sid);
  if (live) {
    if (!canAccessSession(live, normalized)) {
      const err = new Error("forbidden");
      err.status = 403;
      throw err;
    }
    live.lastUsedAt = Date.now();
    const focus = resumeFocusTarget(opts.workspace, live.workspace);
    activeByEmail.set(focusKey(normalized, focus), sid);
    const historyWorkspace = chatFileWorkspace(live.workspace || fileWorkspace);
    await markChatHistoryRead({
      email: normalized,
      sessionId: sid,
      workspace: historyWorkspace,
      root: opts.root,
    });
    enqueueChatTitle({
      email: normalized,
      sessionId: sid,
      workspace: historyWorkspace,
      ...(opts.root ? { root: opts.root } : {}),
    });
    const liveWorkspace = sessionWorkspace(live);
    notifyHomeClients(normalized, "change", {
      source: "agent",
      sessionId: sid,
      status: shownStatus(live),
      ...(liveWorkspace ? { workspace: liveWorkspace } : {}),
    });
    if (opts.sync) {
      checkTailSoon(sid, live);
      return { ...syncedState(sid, live, opts.sync), ...(agentIsCold(live) ? { cold: true } : {}) };
    }
    return {
      ok: true,
      sessionId: sid,
      status: shownStatus(live),
      messages: snapshotMessages(live),
      queueLength: queuedTurnCount(live),
      ...subagentState(live),
      ...(isWriteSession(live)
        ? {
            origin: "write",
            workspace: WRITE_WORKSPACE,
            writePage: live.writePage || "",
            writeBatch: live.writeBatch || "",
            modelLock: WRITE_MODEL_LOCK,
          }
        : {}),
    };
  }

  const loaded = await loadChatHistory({
    email: normalized,
    sessionId: sid,
    workspace: fileWorkspace,
    root: opts.root,
  });
  if (!loaded) {
    const err = new Error("session not found");
    err.status = 404;
    throw err;
  }

  const loadedIsWrite =
    sanitizeChatOrigin(loaded.origin) === "write" ||
    loaded.modelLock === WRITE_MODEL_LOCK;
  const sessionWs = loadedIsWrite ? WRITE_WORKSPACE : fileWorkspace;
  const focus = resumeFocusTarget(opts.workspace, null);
  const priorId = activeByEmail.get(focusKey(normalized, focus));
  if (priorId && priorId !== sid) {
    await releaseFocusFrom(priorId);
  }

  // The chat still opens when its record cannot be read.
  const record = loaded.scheduled
    ? await readFutureAgent(sid).catch((err) => {
        console.error("[future-agents] open chat", err.message);
        return null;
      })
    : null;
  // A message or a state poll can load this chat while the reads above run.
  // That session may already have a turn, so it wins.
  if (sessions.has(sid)) return resumeAgent(sessionId, email, opts);

  /** @type {ChatMessage[]} */
  const messages = (loaded.messages || []).map((m) => messageFromHistory(m));
  applySendEventTimes(messages, loadT3ChatSendEvents(loaded.cursorAgent || ""));

  const uploadRoot = chatUploadDir(normalized, sessionWs, sid);
  const resumedRole = loaded.role || "";

  sessions.set(sid, {
    // The agent starts with the first message, so reading a chat never waits
    // for one. No awaits from the check above to here.
    agent: opts.agent || null,
    freshAgent: !opts.agent,
    email: normalized,
    workspace: sessionWs,
    person: personOfChat({ ...loaded, email: normalized }),
    starter: resolveChatStarter({
      workspace: sessionWs,
      email: normalized,
      starter: loaded.starter,
      firstUserMessage: messages.find((m) => m.role === "user")?.content,
    }),
    createdAt: Date.parse(loaded.started) || Date.now(),
    lastUsedAt: Date.now(),
    uploads: [],
    uploadDirRel: uploadRoot,
    messages,
    status: "idle",
    workingLabel: null,
    runPromise: null,
    turnQueue: [],
    replayUiTranscript: true,
    imessageOrigin: null,
    imessageDeliverFinal: false,
    teamsOrigin: null,
    teamsDeliverFinal: false,
    tiktokOrigin: null,
    tiktokDeliverFinal: false,
    instagramOrigin: null,
    instagramDeliverFinal: false,
    guestCaller: null,
    ephemeralPinned:
      resumedRole === "router" || resumedRole === "thread"
        ? !loaded.ephemeral
        : sessionWs === "jype"
          ? true
          : !loaded.ephemeral,
    appSpoke: delegatedAppSpokeFromHistory(loaded),
    role: resumedRole,
    cursorAgentId: loaded.cursorAgent || "",
    routerSessionId: loaded.routerSession || "",
    routerKey: loaded.routerKey || "",
    relayOrigin: loaded.relayOrigin || null,
    threadSessionIds: Array.isArray(loaded.threads) ? [...loaded.threads] : [],
    modelLock: loadedIsWrite ? WRITE_MODEL_LOCK : loaded.modelLock || "",
    origin: loadedIsWrite ? "write" : "",
    writePage: loaded.writePage || "",
    writeBatch: loaded.writeBatch || "",
    modelChoices: loaded.modelChoices,
    ...(opts.root ? { historyRoot: opts.root } : {}),
  });
  if (loaded.scheduled) {
    const resumed = sessions.get(sid);
    if (record && resumed) attachScheduledToSession(resumed, record);
    else if (resumed) {
      resumed.scheduled = true;
      resumed.scheduledRunAt = loaded.scheduledRunAt || "";
      resumed.scheduledStatus = loaded.scheduledStatus || "pending";
      resumed.forceGrok = false;
      resumed.modelLock = resumed.modelLock || "sonnet";
    }
  }
  const loadedNow = sessions.get(sid);
  loadedNow.waitingOnThreads = threadsWorking(loadedNow);
  chatEvents.baseline(loadedNow);
  activeByEmail.set(focusKey(normalized, focus), sid);
  const historyWorkspace = chatFileWorkspace(sessionWs);
  await markChatHistoryRead({
    email: normalized,
    sessionId: sid,
    workspace: historyWorkspace,
    root: opts.root,
  });
  const firstUser =
    loaded.messages?.find((m) => m.role === "user")?.content ||
    loaded.preview ||
    "";
  if (!loaded.title || isStubChatTitle(loaded.title, firstUser, loaded.starter)) {
    enqueueChatTitle({
      email: normalized,
      sessionId: sid,
      workspace: historyWorkspace,
      ...(opts.root ? { root: opts.root } : {}),
    });
  }
  notifyHomeClients(normalized, "change", {
    source: "agent",
    sessionId: sid,
    status: shownStatus(loadedNow),
    ...(sessionWs ? { workspace: sessionWs } : {}),
  });
  // A message may have come in while the read mark was saved.
  const opened = sessions.get(sid);
  if (!opened) return resumeAgent(sessionId, email, opts);
  if (opts.sync) {
    checkTailSoon(sid, opened);
    return { ...syncedState(sid, opened, opts.sync), ...(agentIsCold(opened) ? { cold: true } : {}) };
  }
  return {
    ok: true,
    sessionId: sid,
    status: shownStatus(opened),
    messages: snapshotMessages(opened),
    queueLength: queuedTurnCount(opened),
    ...subagentState(opened),
    ...(loadedIsWrite
      ? {
          origin: "write",
          workspace: WRITE_WORKSPACE,
          writePage: loaded.writePage || "",
          writeBatch: loaded.writeBatch || "",
          modelLock: WRITE_MODEL_LOCK,
        }
      : {}),
  };
}

/**
 * Names shown on the sent-message tiles. Bytes stay on disk.
 * @param {StagedFile[]} staged
 * @returns {{ name: string, mimeType: string }[]}
 */
function chatFilesForBubble(staged) {
  return normalizeChatFiles(
    (staged || []).map((f) => ({ name: f.name, mimeType: f.mimeType || "" }))
  );
}

/**
 * What the chat shows for a turn that failed. A model or setting the runtime
 * will not run is named, so the person knows what to change.
 * @param {TurnOpts} opts
 * @param {string} [t3Status]
 * @param {string} [said]
 */
function turnErrorReply(opts, t3Status, said, canResume = false, model = null) {
  if (isRejectedModel(opts, t3Status, said)) {
    console.error("[personal-agent] model rejected", JSON.stringify(opts.app.choice), said || "");
    return rejectedReply(opts.app, canResume);
  }
  const stopped = stopReply(t3Status, choiceFromSpec(model)?.model);
  if (stopped) return stopped;
  return canResume ? CUT_REPLY : PA_ERROR_REPLY;
}

/**
 * Whose choice it is, as a senderKey. "" when they have no account here, and
 * then whoever can open the chat may choose.
 * @param {string|undefined} asker
 * @param {import("./message-sender.js").MessageSender|null} from
 */
function blockOwner(asker, from) {
  const email = asker || (from?.owner ? YAN_EMAIL : from?.email);
  return email ? senderKey(email) : "";
}

/**
 * The chat app that waits for the reply hears that a safeguard stopped it.
 * @param {Session} session
 * @param {string} said
 * @param {BlockMark} mark
 * @param {TurnOpts} opts
 */
async function tellBlockedChat(session, said, mark, opts) {
  if (session.role === "router" || !mark.owed || session.interrupting) return;
  const sent = await confirmOutboundDelivery(session, blockNotice(said, mark), opts);
  if (!sent.ok) console.error("[personal-agent] safeguard notice", session.sid, sent.error || sent.skipped);
}

/** @param {TurnOpts} opts @param {string} [t3Status] @param {string} [said] */
function isRejectedModel(opts, t3Status, said) {
  return Boolean(opts?.app && (t3Status === "model_rejected" || isModelRejection(said)));
}

/**
 * True when nobody else may answer this message: it was sent with the model
 * selector, and its reply is only read in the chat.
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function keepsPickedModel(session, opts) {
  return Boolean(opts.app) && isPlainChatTurn(session, opts);
}

/**
 * True when a reply that is cut off gets a Resume button.
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function offersResume(session, opts) {
  return Boolean(opts.asker) && isPlainChatTurn(session, opts);
}

/**
 * The reply is only read in the chat. Router threads, voice calls, and a reply
 * that is owed to Teams or iMessage are not such turns.
 * @param {Session} session
 * @param {TurnOpts} opts
 */
function isPlainChatTurn(session, opts) {
  return Boolean(
    session.role !== "router" &&
      !channelProgressKind(opts) &&
      !session.voiceMode &&
      !opts.voiceUtteranceId &&
      !(session.voiceHistory && opts.promptPlan?.verbatim)
  );
}

/**
 * Settle mentions by what their chat got, whatever else went wrong.
 * @param {MentionCharge[]|null|undefined} charges
 * @param {boolean} [answered] when that is known. The chat can have an answer to someone else since
 */
async function settleMentions(charges, answered) {
  for (const charge of (charges || []).splice(0)) {
    await settleCharge(charge, { answered: answered ?? (await mentionWasAnswered(charge)) });
  }
}

/**
 * True when this turn itself sent its chat the reply. A line sent as an update
 * is none, and neither is what the same thread sent for someone else before.
 * @param {Session} session
 * @param {TurnOpts} opts
 */
async function turnAnswered(session, opts) {
  const kind = channelProgressKind(opts);
  if (!kind) return false;
  const thread = String(session.agent?.agentId || session.cursorAgentId || "");
  return channelHadSend({
    kind,
    ids: callingThreadKeys(originForChannel(session, kind)),
    sinceMs: Number(opts.channelWatchSince) || 0,
    answerFrom: thread ? [thread] : [],
  });
}

/**
 * On disk before the message goes out, so a crash from here on can still tell
 * whether the chat got an answer.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} opts
 */
async function noteTurnCharges(sid, session, opts) {
  if (session.role === "router" || !opts.charges?.length) return;
  await noteMentionCharges(opts.charges, {
    sessionId: sid,
    since: opts.channelWatchSince,
    thread: String(session.agent?.agentId || ""),
    chat: callingThreadKeys(
      session.teamsOrigin || session.imessageOrigin || session.tiktokOrigin || session.instagramOrigin
    ),
    app: originKind(session),
  });
}

/**
 * The turn is over. Each mention it carried is settled, unless its answer is
 * still to come: a new message cut the turn off and takes over the reply, the
 * subagents it waited for are still at work, or a send reminder is next. Then
 * the next turn has the charge, and it is moved before the first await, because
 * that turn can start as soon as this one lets go of the chat.
 * @param {string} sid
 * @param {Session} session
 * @param {TurnOpts} opts
 */
async function closeTurnCharges(sid, session, opts) {
  if (session.role === "router") return;
  const owed = sessions.get(sid) === session ? owedWork(session, opts) : [];
  const charges = (opts.charges || []).splice(0);
  if (!owed.length && !charges.length) return;
  const goesOn =
    sessions.get(sid) === session &&
    (session.interrupting ||
      (session.activeRun?.released?.() && turnWaits(session)) ||
      session.turnQueue?.[0]?.channelNudge);
  /** @type {{ key: string, charges: MentionCharge[], answered?: boolean }} */
  const later = { key: turnKey(session, opts), charges };
  if (goesOn) (session.owedCharges ||= []).push(...charges);
  // The reply comes after the subagents this turn started. A message from
  // someone else in between must not take these.
  else if (owed.length && charges.length) (session.wakeCharges ||= []).push(later);
  const { wake, since, answered: before } = opts.work || {};
  const answered = before === true || ((owed.length > 0 || Boolean(wake)) && (await turnAnswered(session, opts)));
  if (wake && answered) changeSubagentTasks(subagentTasks((task) => task.wakeId === wake), { answered: true });
  if (!goesOn && !owed.length) return settleMentions(charges, wake ? answered : undefined);
  if (!answered) {
    // Until a wake sends the reply, nothing this chat gets is one.
    if (!goesOn && charges.length) await noteMentionCharges(charges, { work: later.key });
    return;
  }
  later.answered = true;
  // Only its own. The chat can wait for other work of the same person.
  const own = owed.filter((task) => task.since === (since || opts.channelWatchSince));
  changeSubagentTasks(own, { answered: true });
  // One that was stopped meanwhile had a wake only for the reply.
  changeSubagentTasks(own.filter((task) => task.status === "cancelled" && task.delivery === "pending"), { delivery: "none", told: false });
}

/**
 * What the chat shows of the reply to one message, the newest one by default.
 * @param {Session} session
 * @param {ChatMessage} [sent]
 */
function shownReply(session, sent) {
  const rows = session.messages || [];
  const from = sent ? rows.indexOf(sent) : rows.findLastIndex(opensTurn);
  if (from < 0) return "";
  const { rows: reply } = replyBlock(rows, from);
  return reply
    .filter((m) => !m.resume && !m.blocked && !isSubagentRow(m))
    .map((m) => String(m.content || "").trim())
    .filter(Boolean)
    .join("\n\n")
    .slice(-8000);
}

/** The rows after a message, up to the next one. @param {ChatMessage[]} rows @param {number} from */
function replyBlock(rows, from) {
  const next = rows.findIndex((m, i) => i > from && opensTurn(m));
  const end = next < 0 ? rows.length : next;
  return { end, rows: rows.slice(from + 1, end) };
}

/**
 * Run one turn in the background; mutate session when done.
 * @param {string} sid
 * @param {Session} session
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {{ data: string, mimeType: string }[]} opts.images
 * @param {ModelSelection} opts.model
 * @param {string} opts.normalized
 * @param {object|null} opts.nowContext
 * @param {number} opts.attachmentCount
 * @param {number} opts.sessionAttachmentCount
 */
async function executeAgentTurn(sid, session, opts) {
  const {
    prompt,
    images,
    model,
    normalized,
    nowContext,
    attachmentCount,
    sessionAttachmentCount,
  } = opts;

  session.pendingNavigate = null;
  session.speaker = opts.speaker || null;
  // A turn with no sender goes on with the work of the one before it.
  if (opts.promptSender) {
    session.promptSender = opts.promptSender;
    session.ownerWork = opts.work ? opts.work.ownerWork : session.ownerWork === true || startsOwnerWork(opts.from);
    // A message in the middle of someone's work, subagents included, does not make it theirs.
    if (!opts.interrupted && !session.subagentsLeft) session.startedBy = opts.from?.via === "mail" && !opts.work?.wake ? null : opts.promptSender;
    if (opts.mention) session.guestCaller = opts.promptSender.guest;
  }
  if (isSubagentId(sid)) takeWork(sid, session, opts);
  session.subagentsLeft = false;
  if (opts.promptPlan) opts.promptPlan.said = senderSection(session, opts);
  const subagentLimits =
    opts.promptSender &&
    subagentLimitText({
      sender: opts.promptSender,
      limits: opts.subagentLimits,
      said: { rows: session.messages || [], chat: senderChat(session) },
      ownerWork: session.ownerWork === true,
    });
  const usageStartedAt = new Date().toISOString();
  const turnId = mintNavigateId();
  session.activeTurnId = turnId;
  session.projectedTailSynced = false;
  if (!opts.channelWatchSince) opts.channelWatchSince = Date.now();
  if (session.role !== "router") {
    opts.charges = [...(session.owedCharges || []), ...(opts.charges || [])];
    session.owedCharges = [];
  }
  session.lastChannelProgressText = "";

  /** @type {ReturnType<typeof composeTurnPrompt>["sent"]|null} */
  let pendingSent = null;
  const pickedOnly = keepsPickedModel(session, opts);
  // What the chat shows of the stream. A line on the way to the reply stays
  // out, unless the thread is from before updates were chosen.
  // A subagent has no reply before its report, so its lines are its progress.
  const shownEvent = updatesAreChosen(session) && !isSubagentId(sid) ? "reply" : "assistant";
  const canResume = offersResume(session, opts);
  // Any attempt that said or did something. Another one could do it twice.
  let started = false;
  /** The model has the message, as far as is known. */
  let reached = false;
  /** Only the wait for a busy model comes before the next attempt. */
  let modelBusy = false;
  const threads = new Set(opts.resume?.threads || []);
  let since = opts.resume?.since || opts.follow?.sentAt || 0;
  if (opts.openId) noteOpenTurn({ id: opts.openId, queued: false });
  // A mention's thread is listed only while it runs and for 10 minutes after,
  // so a restart has to find a run that T3 goes on with. It gets no Resume button.
  // The same goes for a subagent and for a wake, wherever they are.
  const mention =
    !opts.openId &&
    !opts.delegateWatch &&
    (isSubagentId(sid) || Boolean(opts.work?.wake) || (session.role === "thread" && !session.voiceHistory));
  if (mention) opts.openId = randomUUID();
  const noteSent = () => {
    const thread = String(session.agent?.agentId || "");
    const sentAt = Date.now();
    if (thread) threads.add(thread);
    since ||= sentAt;
    reached = true;
    if (opts.untold?.length) changeSubagentTasks(opts.untold, { told: true });
    if (!opts.openId) return;
    noteOpenTurn({
      id: opts.openId,
      thread,
      sentAt,
      since,
      threads: [...threads],
      ...(mention
        ? {
            mention,
            ...(opts.work?.wake ? { wake: opts.work.wake } : {}),
            sessionId: sid,
            email: session.email,
            workspace: sessionWorkspace(session),
            sender: "",
            text: "",
            files: [],
            root: session.historyRoot,
          }
        : {}),
    });
    // After the row above. A worker that dies here finds it and asks T3.
    if (opts.work?.wake) changeSubagentTasks(subagentTasks((task) => task.wakeId === opts.work.wake), { delivery: "delivered" });
  };
  let modelRefused = false;
  /** The model of the last attempt, and whether any of them got to work. */
  let ranOn = model;
  let worked = false;
  /** The line about a turn that a safeguard stopped. @returns {BlockMark} */
  const blockMark = () => {
    const on = choiceFromSpec(ranOn)?.model || "";
    const from = opts.from || null;
    return {
      id: opts.openId || randomUUID(),
      by: blockOwner(opts.asker, from),
      model: on,
      choices: session.role === "router" || session.voiceMode ? [] : blockChoices(on),
      ...(worked || opts.resume?.kind ? { kind: "cut", since, threads: [...threads] } : {}),
      ...(opts.ui ? { ui: opts.ui } : {}),
      ...(from ? { from } : {}),
      ...(channelProgressKind(opts) ? { owed: true } : {}),
      ...(opts.work?.wake ? { wake: opts.work.wake } : {}),
    };
  };
  /** @param {"cut"|"background"|undefined} kind @returns {ResumeMark} */
  const resumeMark = (kind) => {
    // Nobody goes back to a model that would not take the message.
    const choice = modelRefused ? null : opts.app?.choice || opts.choice;
    return {
      id: opts.openId || randomUUID(),
      by: senderKey(opts.asker),
      ...(kind ? { kind, since, threads: [...threads] } : {}),
      ...(choice ? { choice } : {}),
      ...(opts.ui ? { ui: opts.ui } : {}),
    };
  };
  try {
    /** @type {string[]} */
    const chunks = [];
    /** @param {any} run */
    const readRun = async (run) => {
      session.activeRun = run;
      session.asideRun = null;
      // Interrupted or stopped while the run was starting, so nothing cancelled it.
      const stopped = session.interrupting || sessions.get(sid) !== session;
      if (stopped) await letGoOfRun(session, run);
      try {
        if (typeof run.stream === "function") {
          for await (const event of run.stream()) {
            if (session.interrupting) break;
            if (
              session.role === "router" &&
              event?.type === "tool_call" &&
              (event.status === "running" || event.status === "completed")
            ) {
              const toolName = String(event.name || "");
              console.log("[personal-agent] router tool", toolName, event.status);
              if (event.status === "running" && !routerToolAllowed(toolName)) {
                console.error("[personal-agent] router blocked tool", toolName);
                if (typeof run.cancel === "function") await run.cancel().catch(() => {});
                break;
              }
            }
            if (event?.type === "tool_call") started = worked = true;
            if ((event?.type === "assistant" || event?.type === "reply") && event.message?.content) {
              for (const block of event.message.content) {
                if (block?.type === "text" && typeof block.text === "string") {
                  if (event.type === "assistant") chunks.push(block.text);
                  if (block.text.trim()) started = true;
                  if (block.text.trim() && !isProviderErrorLine(block.text)) worked = true;
                  if (event.type !== shownEvent) continue;
                  if (opts.app && !opts.app.onFallback && block.text.trim()) opts.app.heard = true;
                  noteStreamedAssistant(session, sid, block.text, event.startedAt);
                }
              }
            }
          }
        }
      } catch (err) {
        if (!session.interrupting) {
          console.error("[personal-agent] stream", err);
        }
      }
      if (session.interrupting) {
        const err = new Error("interrupted");
        throw err;
      }
      const ended = await run.wait();
      session.subagentsLeft = run.released?.() === true;
      if (ended?.started || String(ended?.result || "").trim()) started = true;
      return ended;
    };
    const outcome = await runWithModelFallback({
      prefix: "personal-agent",
      preferredModel: model,
      delaysMs: INTERACTIVE_MODEL_DELAYS_MS,
      // The person chose the model after a safeguard, so no other one answers.
      fallbackModel: opts.resume?.chosen ? null : guestTurnFallback(session),
      fallbackDelaysMs: INTERACTIVE_FALLBACK_DELAYS_MS,
      laterDelaysMs: [],
      mayTryAgain: ({ capacityFailed, isFallback, result }) => {
        if (opts.follow) return false;
        modelBusy = capacityFailed && !isFallback;
        return (
          !(pickedOnly && capacityFailed && !started) ||
          (!isFallback && isModelOverloaded(result?.error))
        );
      },
      shouldAbort: () =>
        !sessions.has(sid) ||
        sessions.get(sid) !== session ||
        Boolean(session.interrupting),
      onBeforeAttempt: async ({ model: nextModel, recreate, isFallback }) => {
        if (opts.app) opts.app.onFallback = isFallback;
        setSessionWorkingLabel(
          session,
          sid,
          workingLabelForAttempt({ isFallback, recreate })
        );
        // It stays in the session that has the message.
        if (opts.follow) return;
        if (recreate && !(modelBusy && opts.resume?.kind)) {
          await replaceSessionAgent(session, nextModel);
        } else {
          const beforeId = session.cursorAgentId || "";
          await ensureSessionAgent(session, nextModel);
          if (sessions.get(sid) === session && session.cursorAgentId !== beforeId) {
            persistSessionHistory(sid, session);
          }
        }
      },
      run: async (nextModel) => {
        ranOn = nextModel;
        if (opts.follow) {
          reached = true;
          threads.add(opts.follow.thread);
          const stopped = () => Boolean(session.interrupting) || sessions.get(sid) !== session;
          const found = await followT3Message({
            threadId: opts.follow.thread,
            since: opts.follow.sentAt,
            model: nextModel,
            cwd: REPO_ROOT,
            releaseWhen: () => turnWaits(session),
            stopped,
          });
          if (stopped()) throw new Error("interrupted");
          if (!found) {
            reached = false;
            throw new Error("the message never reached the model");
          }
          session.agent = found.agent;
          session.replayUiTranscript = false;
          return readRun(found.run);
        }
        const beforeId = session.cursorAgentId || "";
        const canSend = typeof session.agent?.send === "function";
        const canWatch = opts.delegateWatch && typeof session.agent?.watch === "function";
        if (!session.agent || (!canSend && !canWatch)) {
          await ensureSessionAgent(session, nextModel);
        }
        const liveId = String(session.agent?.agentId || "");
        if (liveId && liveId !== beforeId) {
          session.cursorAgentId = liveId;
          persistSessionHistory(sid, session);
        }
        const { sender: askedBy } = turnWork(session);
        const mayUseVault = turnMayUseVault(session);
        const sendOpts = {
          model: nextModel,
          role: session.role || "",
          strictModel: Boolean(opts.app),
          // T3 can restart in the middle of a turn. One failed read must not end a subagent's step.
          keepWaiting: canResume || isSubagentId(sid),
          person: usagePerson(session),
          job: usageKind(session, opts),
          // Asked when the message goes out. Someone can write while it is handed over.
          subagentLimits: () => {
            const now = turnWork(session).sender;
            return isSubagentId(sid) && now && now !== askedBy ? limitsNow(session) : subagentLimits;
          },
          ownerTurn: () => mayUseVault && turnMayUseVault(session),
          asker: () => askerNote(session),
          releaseWhen: () => turnWaits(session),
          stopped: () => Boolean(session.interrupting) || sessions.get(sid) !== session,
          local: {
            customTools: sessionCustomTools(sid, session, opts),
          },
        };
        if (opts.voiceUtteranceId && opts.promptPlan) {
          const live = takeVoiceTextBeforeSend(opts.voiceUtteranceId);
          if (live && live !== opts.bubble) {
            opts.bubble = live;
            opts.promptPlan.turn = replaceVoiceUserText(opts.promptPlan.turn, live);
          }
        }
        const composePayload = () => {
          // A session of its own has the message and what it did. A new one
          // gets both in the prompt.
          const fresh = session.replayUiTranscript;
          const cut = opts.resume?.kind ? opts.resume : canResume && started ? { kind: "cut" } : null;
          const sent = opts.resume?.sent || (cut ? session.messages.findLast(opensTurn) : undefined);
          const history = fresh ? formatVisibleTranscript(session, opts.bubble, sent) : "";
          const owner = opts.promptSender?.operator !== false;
          let turnPrompt = prompt;
          pendingSent = null;
          sendOpts.styleKnown = false;
          if (opts.promptPlan) {
            const note =
              cut &&
              resumeNote({
                kind: cut.kind,
                since,
                threads: [...threads],
                current: fresh ? "" : String(session.agent?.agentId || ""),
                message: owner ? opts.bubble : quoteLines(opts.bubble),
                partial: shownReply(session, sent),
                blockedOn: cut.blockedOn,
              });
            const turn = !fresh && cut?.bareTurn ? cut.bareTurn : opts.promptPlan.turn;
            const composed = composeTurnPrompt(
              !note
                ? opts.promptPlan
                : owner
                  ? { ...opts.promptPlan, turn: `${turn}\n\n${note}` }
                  : { ...opts.promptPlan, turn, before: note.replace("the message above", "the message below") },
              session.lastSentContext || null,
              session.agent
            );
            turnPrompt = composed.text;
            pendingSent = composed.sent;
            // This agent has the reply rules from the full prompt.
            sendOpts.styleKnown = !composed.full;
          } else {
            session.lastSentContext = null;
          }
          const text = history ? `${history}\n\n${turnPrompt}` : turnPrompt;
          return images.length > 0 ? { text, images } : text;
        };
        await noteTurnCharges(sid, session, opts);
        const sendPayload = composePayload();
        noteSent();
        chunks.length = 0;
        let run;
        if (opts.delegateWatch && typeof session.agent?.watch === "function") {
          run = await session.agent.watch({ releaseWhen: () => turnWaits(session) });
        } else try {
          run = await sendLocalAgentTurn({
            agent: session.agent,
            payload: sendPayload,
            sendOpts,
            agentId: session.cursorAgentId || liveId,
            cwd: REPO_ROOT,
          });
        } catch (err) {
          const cursorBound =
            isDisabledCursorProviderError(err) ||
            /resume failed for .+: provider cursor/i.test(
              err instanceof Error ? err.message : String(err)
            );
          if (!isAgentBusyError(err) && !cursorBound) throw err;
          console.warn(
            cursorBound
              ? `[personal-agent] Cursor thread ${session.cursorAgentId} cannot continue; starting a Claude thread`
              : `[personal-agent] stale run still blocking ${session.cursorAgentId}; starting a new agent`
          );
          await replaceSessionAgent(session, nextModel);
          persistSessionHistory(sid, session);
          await noteTurnCharges(sid, session, opts);
          const again = composePayload();
          noteSent();
          chunks.length = 0;
          run = await session.agent.send(again, sendOpts);
        }
        return readRun(run);
      },
    });
    if (outcome.aborted || session.interrupting) {
      if (sessions.get(sid) !== session && session.agent) {
        // Stopped while its agent was starting. Nothing else holds that agent.
        const orphan = session.agent;
        session.agent = null;
        await disposeLocalAgent(orphan);
      }
      session.pendingNavigate = null;
      await closeTurnCharges(sid, session, opts);
      if (session.interrupting) releaseTurnRun(session);
      if (opts.voiceUtteranceId) onVoiceUtteranceDropped(sid, opts.voiceUtteranceId);
      return;
    }
    if (!sessions.has(sid) || sessions.get(sid) !== session) return;
    let result = outcome.result;
    if (
      pickedOnly &&
      outcome.capacityFailed &&
      !started &&
      result?.t3Status !== "model_rejected" &&
      !stopReply(result?.t3Status)
    ) {
      throw Object.assign(new Error(result?.error || "model unavailable"), { t3Status: "capacity" });
    }
    const stoppedOnPurpose = canResume && result?.stopped === true;
    if (stoppedOnPurpose) {
      // A line that was not meant for the chat is no reply.
      const last = shownEvent === "assistant" && chunks.findLast((text) => text.trim());
      result = { ...result, status: "finished", result: last || STOPPED_REPLY };
    }
    const saidNothing = !started && !String(result?.result || "").trim();
    const cutOff = canResume && (!result || result.status === "error" || saidNothing);
    const lostWork = canResume && !cutOff && result.subagentsLost === true;
    // Before the turn is announced as over, so a client that asks for its
    // limits then sees the final count. A reply that is cut off is paid for
    // when it is resumed.
    if (session.role !== "router") {
      await settleAppTurn(opts.app, {
        answered: stoppedOnPurpose
          ? opts.app?.heard === true
          : !outcome.usedFallback && result?.status !== "error" && !cutOff && !lostWork,
      });
    }
    const shownPrompt =
      opts.scheduledKickoff && session.futureAgentRecord?.prompt
        ? session.futureAgentRecord.prompt
        : opts.work?.wake
          ? subagentTasks((task) => task.wakeId === opts.work.wake).map(resultRowText).join(", ")
          : opts.bubble || prompt;
    // Not awaited here. The reply goes on disk before the usage file, which
    // can be slow. Both are done before the turn counts as finished.
    const usageLogged = logSdkResult({
      person: usagePerson(session),
      kind: usageKind(session, opts),
      threadId: sid,
      conversationId: session.cursorAgentId || "",
      prompt: shownPrompt,
      model: outcome.model || model,
      result: result || { status: "error" },
      startedAt: usageStartedAt,
      always: true,
    }).catch((err) => console.error("[usage] turn log failed", err));
    if (cutOff) {
      await usageLogged;
      const last = String(result?.result || "");
      if (shownEvent === "assistant" && !isProviderErrorLine(last)) noteStreamedAssistant(session, sid, last);
      syncProjectedTail(session);
      throw Object.assign(new Error(result?.error || "the reply was cut off"), { t3Status: result?.t3Status });
    }
    if (opts.work?.wake && !started && result?.status === "error") {
      await usageLogged;
      throw Object.assign(new Error(result.error || "the wake failed"), { t3Status: result.t3Status });
    }
    if (outcome.usedFallback) {
      console.warn(
        `[personal-agent] turn used ${outcome.model?.id} after its first choice failed`
      );
    }

    if (opts.scheduledKickoff) {
      session.scheduledStatus = await futureAgents.finish(
        sid,
        result?.status === "error" ? "failed" : "done"
      );
      if (session.scheduledStatus === "done") {
        await continueRepeatedFutureAgent(session.futureAgentRecord).catch((err) => {
          console.error("[future-agents] repeat", err);
        });
      }
      if (session.futureAgentRecord) {
        session.futureAgentRecord = {
          ...session.futureAgentRecord,
          status: session.scheduledStatus,
        };
      }
    }

    // What it said before a stop is no answer.
    let content =
      result?.status === "error" && stopReply(result.t3Status)
        ? turnErrorReply(opts, result.t3Status, result.error, false, ranOn)
        : result && typeof result.result === "string"
          ? result.result.trim()
          : "";
    if (!content) {
      for (let i = chunks.length - 1; i >= 0; i--) {
        const piece = String(chunks[i] || "").trim();
        if (piece) {
          content = piece;
          break;
        }
      }
    }
    if (!content && opts.delegateWatch) {
      await usageLogged;
      await closeTurnCharges(sid, session, opts);
      forgetDelegateWatch(sid);
      // The 10 minutes a hidden chat has left start at the end of its turn.
      if (shouldPersistChatEphemeral(session) === true) await persistSessionHistory(sid, session);
      releaseTurnRun(session);
      session.lastResult = {
        content: "",
        status: result?.status || "finished",
        model: outcome.model?.id || model.id,
        attachmentCount,
        sessionAttachmentCount,
        nowContext: null,
      };
      endOwnerWork(session);
      afterTurn(sid, session, "idle");
      return;
    }
    if (!content) {
      content =
        result?.status === "error"
          ? turnErrorReply(opts, result.t3Status, result.error)
          : EMPTY_TURN_REPLY;
    }

    const parsed = parseAgentReply(content);
    content = stripAgentSentFooter(
      parsed.content || (parsed.widgets.length ? "" : EMPTY_TURN_REPLY)
    );
    if (!content && !parsed.widgets.length) content = EMPTY_TURN_REPLY;
    const routeLine = String(session.voiceRouteReply || "").trim();
    const historyContent = routeLine || content;
    const historyWidgets = routeLine ? undefined : parsed.widgets;
    const block = result?.status === "error" && result.t3Status === "refused" && !routeLine ? blockMark() : null;
    if (block) session.messages.push(stampMessage("assistant", content, undefined, { endOfTurn: true, blocked: block }));
    const placed = block ? "" : placeWebsiteAssistantBubble(session.messages, historyContent, {
      widgets: historyWidgets,
      endOfTurn: true,
      channel: sessionHasChannel(session),
    });
    if (placed === "skip" && routeLine) {
      applyVoiceRouterHistoryReply(session);
    } else if (placed === "skip") {
      const last = session.messages[session.messages.length - 1];
      if (last && last.role === "assistant") last.endOfTurn = true;
    }
    await persistSessionHistory(sid, session);
    await usageLogged;
    session.lastUsedAt = Date.now();
    if (String(result?.status || "").toLowerCase() !== "error") {
      session.replayUiTranscript = false;
      if (pendingSent && pendingSent.agent === session.agent) {
        session.lastSentContext = pendingSent;
      }
    } else {
      session.lastSentContext = null;
    }
    if (block) await tellBlockedChat(session, content, block, opts);
    const finishedStatus = result?.status === "error" ? "error" : "idle";
    if (finishedStatus === "idle" && !session.interrupting) {
      content = await settleOutboundSend(
        session,
        sid,
        content,
        opts,
        outcome.model || model
      );
    }
    if (session.interrupting) {
      await closeTurnCharges(sid, session, opts);
      releaseTurnRun(session);
      if (opts.voiceUtteranceId) onVoiceUtteranceDropped(sid, opts.voiceUtteranceId);
      return;
    }
    await ensureMentionRouted(sid, session);
    await closeTurnCharges(sid, session, opts);
    if (applyVoiceRouterHistoryReply(session)) {
      await persistSessionHistory(sid, session);
    }
    const projected = syncProjectedTail(session);
    if (projected) {
      if (!block) content = projected;
      await persistSessionHistory(sid, session);
    }
    session.projectedTailSynced = true;
    if (lostWork) {
      session.messages.push(
        stampMessage("assistant", BACKGROUND_CUT_REPLY, undefined, { endOfTurn: true, resume: resumeMark("background") })
      );
      await persistSessionHistory(sid, session);
    }
    const heard = content;
    if (session.voiceRouteReply) content = session.voiceRouteReply;
    if (opts.voiceUtteranceId) {
      onVoiceTurnFinished({
        sessionId: sid,
        utteranceId: opts.voiceUtteranceId,
        content: heard,
      });
    }
    releaseTurnRun(session);
    session.lastResult = {
      content,
      widgets: parsed.widgets,
      status: result?.status || "finished",
      ...(result?.status === "error" && result.error ? { error: oneLine(result.error, 500) } : {}),
      model: outcome.model?.id || model.id,
      attachmentCount,
      sessionAttachmentCount,
      nowContext: nowContext
        ? {
            inClass: nowContext.inClass,
            currentClass: nowContext.currentClass,
            dateKey: nowContext.dateKey,
            localTime: nowContext.localTime,
          }
        : null,
    };
    if (isHomeUser(normalized)) {
      gitAddCommitPush({
        paths: [`home/${normalized}`],
        message: `home: agent update for ${normalized}`,
      }).catch((err) => console.error("[personal-agent] git publish", err));
    }

    if (finishedStatus === "idle") {
      enqueueBrainExtraction({
        email: normalized,
        sessionId: sid,
        userText: opts.bubble,
        assistantText: content,
        // The thread a router hands a mention to has the same message.
        speaker: session.role === "router" ? null : session.speaker,
        person: usagePerson(session),
      });
    }

    if (session.interrupting) return;
    endOwnerWork(session);
    const voiceCard = claimVoiceThreadReply(session);
    afterTurn(sid, session, finishedStatus);
    if (voiceCard) void publishClaimedVoiceReply(session, voiceCard);
  } catch (err) {
    if (
      session.interrupting ||
      (err instanceof Error && err.message === "interrupted")
    ) {
      session.pendingNavigate = null;
      await closeTurnCharges(sid, session, opts);
      releaseTurnRun(session);
      if (opts.voiceUtteranceId) onVoiceUtteranceDropped(sid, opts.voiceUtteranceId);
      return;
    }
    console.error("[personal-agent] run", err);
    if (session.role !== "router") await settleAppTurn(opts.app, { answered: false });
    if (!sessions.has(sid) || sessions.get(sid) !== session) return;
    const lost = opts.follow && !reached && !opts.app && isSubagentId(sid) ? latestTask(sid) : null;
    if (lost?.status === "running") {
      // The worker died just before T3 had the task.
      releaseTurnRun(session);
      await withParent(lost, (parent) => recoverTask(lost, parent, { again: true }));
      return;
    }
    await ensureMentionRouted(sid, session);
    // Before the charges. A mention that is answered after the next try is not over.
    // One that a safeguard or a question stopped is not sent again.
    const stopped = stopReply(err?.t3Status);
    const wakesAgain =
      opts.work?.wake && !started && !stopped && dropWake(session, opts.work.wake, { failed: !opts.follow });
    await closeTurnCharges(sid, session, opts);
    session.lastSentContext = null;
    if (opts.scheduledKickoff) {
      session.scheduledStatus = "failed";
      if (session.futureAgentRecord) {
        session.futureAgentRecord = {
          ...session.futureAgentRecord,
          status: "failed",
        };
      }
      await futureAgents.finish(sid, "failed");
    }
    const unavailable = pickedOnly && !started && isCapacityFailure(err);
    const rejected = isRejectedModel(opts, err?.t3Status, err?.message);
    // Nothing new ran, but an earlier attempt can have done something.
    modelRefused = unavailable || rejected;
    const kind = reached && !modelRefused ? "cut" : opts.resume?.kind;
    if ((unavailable && !kind) || (canResume && err?.t3Status === "needs_input")) {
      // This agent still holds the message it never answered, or a question
      // nobody can see. The next turn starts a new one from the transcript.
      await disposeLocalAgent(session.agent).catch(() => {});
      session.agent = null;
      session.cursorAgentId = "";
      session.replayUiTranscript = true;
    }
    const fallback =
      session.voiceRouteReply ||
      (unavailable
        ? unavailableReply(opts.app, model)
        : turnErrorReply(opts, err?.t3Status, err?.message, canResume, ranOn));
    if (session.voiceRouteReply) {
      applyVoiceRouterHistoryReply(session);
    } else if (!wakesAgain) {
      const block = err?.t3Status === "refused" ? blockMark() : null;
      session.messages.push(
        stampMessage("assistant", fallback, undefined, {
          endOfTurn: true,
          ...(block ? { blocked: block } : canResume ? { resume: resumeMark(kind) } : {}),
        })
      );
      if (block) {
        await persistSessionHistory(sid, session);
        await tellBlockedChat(session, fallback, block, opts);
      }
    }
    await persistSessionHistory(sid, session);
    session.lastUsedAt = Date.now();
    releaseTurnRun(session);
    if (opts.voiceUtteranceId) {
      onVoiceTurnFinished({
        sessionId: sid,
        utteranceId: opts.voiceUtteranceId,
        content: fallback,
      });
    }
    session.lastResult = {
      content: fallback,
      status: "error",
      error: oneLine(err instanceof Error ? err.message : err, 500),
      model: model.id,
      attachmentCount,
      sessionAttachmentCount,
      nowContext: null,
    };

    if (session.interrupting) return;
    endOwnerWork(session);
    const voiceCard = claimVoiceThreadReply(session);
    afterTurn(sid, session, "error");
    if (voiceCard) void publishClaimedVoiceReply(session, voiceCard);
  } finally {
    closeOpenTurn(opts.openId);
    // A message took its place before the model had the results.
    if (opts.work?.wake && !reached && sessions.get(sid) === session) dropWake(session, opts.work.wake);
    if (session.role === "router") {
      for (const paid of [opts.app, ...(opts.charges || [])]) {
        if (!paid) continue;
        paid.routerDone = true;
        if (session.pendingApp === paid) session.pendingApp = null;
        if (session.pendingCharge === paid) session.pendingCharge = null;
        // The thread that took the message settles it.
        if (!paid.handedOff) await settleCharge(paid, { answered: false });
      }
    } else {
      // Stopped or interrupted. It counts once the person saw some of it.
      await settleAppTurn(opts.app, {
        answered: opts.app?.heard === true && !opts.app.onFallback,
      });
      await closeTurnCharges(sid, session, opts);
    }
    if (session.status !== "running") forgetDelegateWatch(sid);
    if (session.status !== "running") {
      let otherRunning = false;
      for (const [id, s] of sessions.entries()) {
        if (id === sid) continue;
        if (s.status === "running") otherRunning = true;
      }
      if (!otherRunning) {
        await closeAgentBrowser().catch(() => {});
      }
    }
  }
}

/**
 * @param {string} sessionId
 * @param {string} email
 * @param {string} message
 * @param {unknown} [attachmentsRaw]
 * @param {unknown} [uiContextRaw]
 * @param {unknown} [interruptRaw]
 * @param {{
 *   files?: AttachmentSource[],
 *   mail?: { fromSessionId?: string },
 *   app?: boolean,
 *   modelChoice?: unknown,
 *   appTurn?: import("./chat-models.js").AppTurn|null,
 *   resume?: unknown,
 *   block?: { id?: unknown, answer?: unknown, from?: import("./subagent-rules.js").PromptSender },
 *   resend?: { files: StagedFile[] },
 *   asker?: string,
 *   openId?: string,
 *   sender?: string,
 *   speaker?: import("./brain-extraction.js").Speaker|null,
 *   charges?: MentionCharge[],
 * }} [opts] files: pre-uploaded draft files on disk. mail skips focus, pin, and channel delivery.
 *   app: the API sets this for a signed-in web or app send, and only those use
 *   the selector and its limits. appTurn: an app send already charged.
 *   resume: go on with a turn that was cut off, by the id on its error. Only with app.
 *   block: the answer to a turn that a safeguard stopped, by the id on its line.
 *   from: who answered in a chat app, where the server checked them.
 *   resend, asker, openId: a message that a crash caught before the model had it.
 *   sender: the verified email of whoever sent this, from a caller that checked
 *   it. An app send uses email. Mail, wakes and restarts leave it out.
 *   speaker: the same for a mention, where a guest has no email here.
 *   charges: what a mention was charged. If this throws, the caller settles it.
 */
export async function messageAgent(
  sessionId,
  email,
  message,
  attachmentsRaw,
  uiContextRaw,
  interruptRaw,
  opts = {}
) {
  const sid = String(sessionId || "").trim();
  const send = async () => {
    if (opts.block) {
      const again = await claimBlock(sid, email, opts.block, uiContextRaw, opts);
      if (again.state) return again.state;
      try {
        message = again.text;
        uiContextRaw = again.ui || uiContextRaw;
        attachmentsRaw = [];
        interruptRaw = false;
        return await charged({ ...opts, ...again.turn, block: undefined, files: [], resume: again });
      } finally {
        again.release();
      }
    }
    if (!opts.app || !opts.resume) return charged({ ...opts, resume: undefined });
    const again = await claimResume(sid, email, opts.resume, uiContextRaw, opts.modelChoice);
    try {
      message = again.text;
      uiContextRaw = again.ui || uiContextRaw;
      attachmentsRaw = [];
      interruptRaw = false;
      return await charged({ ...opts, files: [], resume: again, modelChoice: again.modelChoice });
    } finally {
      again.release();
    }
  };
  const charged = async (opts) => {
    const appTurn = opts.app
      ? await openSessionAppTurn(sid, email, uiContextRaw, interruptRaw, opts.modelChoice)
      : opts.appTurn;
    try {
      return await acceptMessage(sessionId, email, message, attachmentsRaw, uiContextRaw, interruptRaw, {
        ...opts,
        appTurn,
      });
    } catch (err) {
      if (opts.app) await settleAppTurn(appTurn, { answered: false });
      // It interrupted a mention and then did not start, so nobody answers that one.
      const session = sessions.get(sid);
      if (!session?.runPromise) await settleMentions(session?.owedCharges);
      throw err;
    }
  };
  const clientId = /^[\w.-]{8,80}$/.test(String(opts?.clientId || "")) ? String(opts.clientId) : "";
  if (!clientId) {
    try {
      return await send();
    } finally {
      touchChat(sid);
    }
  }
  const key = `${canonicalizeEmail(email)}\n${sid}\n${clientId}`;
  const earlier = acceptedSends.get(key);
  if (earlier) {
    // The same tap again, after its answer was lost. It already has its turn.
    const first = await earlier;
    const session = sessions.get(sid);
    if (opts.sync && session) {
      return { ...syncedState(sid, session, opts.sync, { always: true }), queued: first.queued, duplicate: true };
    }
    return { ...first, duplicate: true };
  }
  const job = send();
  acceptedSends.set(key, job);
  if (acceptedSends.size > ACCEPTED_SENDS_MAX) {
    acceptedSends.delete(acceptedSends.keys().next().value);
  }
  try {
    return await job;
  } catch (err) {
    acceptedSends.delete(key);
    throw err;
  } finally {
    touchChat(sid);
  }
}

/**
 * What this chat runs on when nobody picks a model.
 * @param {Session} session
 */
function chatOwnSpec(session) {
  return guestTurnModelSpec(session, false);
}

/**
 * What the selector starts on for this person here. For a subagent that is what
 * it runs on. In any other chat it is what they last sent with.
 * @param {string} sid
 * @param {Session} session
 * @param {string} email
 */
function savedChoice(sid, session, email) {
  return isSubagentId(sid) ? choiceFromSpec(chatOwnSpec(session)) : session.modelChoices?.[email];
}

/**
 * GET /agent/model-options, for the signed-in person.
 * @param {string} email
 * @param {{ workspace?: string, sessionId?: unknown }} [opts]
 */
export async function getModelOptions(email, opts = {}) {
  const normalized = canonicalizeEmail(email);
  const workspace = normalizeJypeWorkspace(opts.workspace);
  if (!canUseAgent(normalized, workspace)) {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  }
  const sid = sanitizeSessionId(opts.sessionId);
  const session = sid
    ? sessions.get(sid) || (await hydrateAgentSession(sid, normalized, { workspace }))
    : null;
  if (!session) return modelOptions({ email: normalized });
  if (!canAccessSession(session, normalized)) {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  }
  return modelOptions({
    email: normalized,
    saved: savedChoice(sid, session, normalized),
    ownSpec: chatOwnSpec(session),
    pinned: isWriteSession(session),
  });
}

/**
 * Check and charge one web or app message before anything in the chat moves.
 * A refusal leaves a running turn running.
 * @param {string} sid
 * @param {string} email the verified sender, not whoever started the chat
 */
async function openSessionAppTurn(sid, email, uiContextRaw, interruptRaw, asked) {
  const normalized = canonicalizeEmail(email);
  const session =
    sessions.get(sid) ||
    (await hydrateAgentSession(sid, normalized, {
      workspace: focusWorkspace(normalizeUiContext(uiContextRaw)?.workspace),
    }));
  // acceptMessage answers these. A Write chat keeps its one model.
  if (!session || !canAccessSession(session, normalized) || isWriteSession(session)) return null;
  resolveIncomingTurnMode(session.status, isTruthyFlag(interruptRaw), queuedTurnCount(session));
  return openAppTurn({
    email: normalized,
    sessionId: sid,
    saved: savedChoice(sid, session, normalized),
    ownSpec: chatOwnSpec(session),
    asked,
  });
}

/**
 * Start an open chat's agent before its first message, because someone began
 * to type one. Opening a chat never does this. Nothing in the chat changes: no
 * status, no saved file, no event. An agent nobody uses goes away with the
 * idle session.
 * @param {string} sessionId
 * @param {string} email
 */
export async function warmAgent(sessionId, email) {
  const session = sessions.get(String(sessionId || "").trim());
  if (!session) return { ok: true, warming: false };
  if (!canAccessSession(session, canonicalizeEmail(email))) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  if (!agentIsCold(session)) return { ok: true, warming: Boolean(session.warming) };
  session.lastUsedAt = Date.now();
  session.warming = (async () => {
    try {
      return await createLocalAgent({
        model: modelSelection(guestTurnModelSpec(session, false)),
        cwd: REPO_ROOT,
        role: session.role,
      });
    } catch (err) {
      // The first message starts one as usual, and reports what is wrong.
      console.warn("[personal-agent] early start", err instanceof Error ? err.message : err);
      return null;
    }
  })();
  return { ok: true, warming: true };
}

/** @param {number} status @param {string} code @param {string} message */
function resumeError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Find a turn that was cut off and hold it, so a second tap cannot resume it
 * twice. The error stays in the chat until the resumed turn is accepted.
 * @param {string} sid
 * @param {string} email the verified sender
 * @param {unknown} idRaw
 * @param {unknown} uiContextRaw
 * @param {any} asked the model the client sent
 */
async function claimResume(sid, email, idRaw, uiContextRaw, asked) {
  const normalized = canonicalizeEmail(email);
  const id = String(idRaw);
  const session = await openStoppedChat(sid, normalized, uiContextRaw);
  const found = findCutTurn(session, id);
  const mark = found?.failed.resume;
  if (!found || mark.closed || session.resuming?.has(id)) {
    throw resumeError(409, "resume_gone", "That was already resumed.");
  }
  if (mark.by !== senderKey(normalized)) {
    throw resumeError(403, "resume_not_yours", "Only the person who sent this can resume it.");
  }
  const wanted = normalizeChatFiles(found.sent.files);
  const files = uploadsNamed(session, wanted);
  // A turn that was under way has read them, and goes on without.
  if (files.length < wanted.length && !mark.kind) {
    throw resumeError(
      409,
      "resume_files_gone",
      "A file on that message is gone, so it can't be resumed. Attach it and send again."
    );
  }
  const held = (session.resuming ||= new Set());
  held.add(id);
  const text = String(found.sent.content || "").trim();
  const modelChoice = resumeChoice(asked, session.modelChoices?.[normalized], mark.choice);
  return {
    id,
    text: text === "(attachment)" ? "" : text,
    files,
    sent: found.sent,
    kind: mark.kind,
    since: mark.since,
    threads: mark.threads,
    ui: mark.ui,
    modelChoice,
    // Resuming is not a new pick for the rest of the chat.
    keepChoice: modelChoice === mark.choice,
    release: () => held.delete(id),
  };
}

/** The chat of a turn that did not finish. @param {string} sid @param {string} normalized @param {unknown} uiContextRaw */
async function openStoppedChat(sid, normalized, uiContextRaw) {
  const session =
    sessions.get(sid) ||
    (await hydrateAgentSession(sid, normalized, {
      workspace: focusWorkspace(normalizeUiContext(uiContextRaw)?.workspace),
    }));
  if (!session) throw Object.assign(new Error("session not found"), { status: 404 });
  if (!canAccessSession(session, normalized)) {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  }
  await hydrateUploads(session);
  return session;
}

/** @param {Session} session @param {string} id @param {NonNullable<BlockMark["answer"]>} answer */
function answerBlock(session, id, answer) {
  for (const row of session.messages || []) {
    // A new object, because clients are told about changes by comparing it.
    if (row.blocked?.id === id) row.blocked = { ...row.blocked, answer };
  }
}

/**
 * What the chat runs on from here, until someone picks another model.
 * @param {Session} session
 * @param {string} [email] whose pick it is, when they chose in the app
 */
function keepBlockChoice(session, email) {
  // A Write chat goes back to its one model after this message.
  if (isWriteSession(session)) return;
  session.modelLock = choiceToLock(AFTER_BLOCK_CHOICE);
  if (session.voiceModelSpec) session.voiceModelSpec = specForChoice(AFTER_BLOCK_CHOICE);
  const voice = session.voiceHistory === "thread" ? session.email : "";
  for (const one of [email, voice]) {
    if (one) session.modelChoices = { ...session.modelChoices, [one]: AFTER_BLOCK_CHOICE };
  }
}

/**
 * Take the person's answer to a turn that a safeguard stopped. "stop" ends it
 * here. "continue" holds the turn for the same message on Sonnet, and nothing
 * ever does that without this answer.
 * @param {string} sid
 * @param {string} email
 * @param {{ id?: unknown, answer?: unknown, from?: import("./subagent-rules.js").PromptSender }} block
 * @param {unknown} uiContextRaw
 * @param {{ app?: boolean, sync?: any }} opts
 */
async function claimBlock(sid, email, block, uiContextRaw, opts) {
  const normalized = canonicalizeEmail(email);
  const id = String(block.id || "");
  const answer = block.answer === "continue" || block.answer === "stop" ? block.answer : "";
  if (!answer) throw Object.assign(new Error("answer must be continue or stop"), { status: 400 });
  const session = await openStoppedChat(sid, normalized, uiContextRaw);
  const rows = session.messages || [];
  const at = rows.findIndex((m) => m?.blocked?.id === id);
  const mark = rows[at]?.blocked;
  const state = () =>
    opts.sync
      ? { ...syncedState(sid, session, opts.sync, { always: true }), queued: false }
      : { ok: true, sessionId: sid, status: shownStatus(session), messages: snapshotMessages(session), queued: false };
  if (mark?.answer === "stop" && answer === "stop") return { state: state() };
  if (!blockIsOpen(mark) || session.resuming?.has(id)) throw resumeError(409, "block_gone", "That was already answered.");
  const asked = senderFromRecord(mark.from, session.guestCaller);
  const mine = opts.app ? !mark.by || mark.by === senderKey(normalized) : mayAnswerBlock(mark, session, block.from);
  if (!mine) throw resumeError(403, "block_not_yours", "Only the person who sent this can choose.");
  if (answer === "stop") {
    answerBlock(session, id, "stop");
    if (session.status === "error") session.status = "idle";
    await persistSessionHistory(sid, session, { quiet: true });
    notifyHomeClients(session.email, "change", { source: "agent", sessionId: sid, status: shownStatus(session) });
    return { state: state() };
  }
  if (mark.wake) {
    // Nobody wrote this turn. The same results wake the chat again.
    const tasks = subagentTasks((task) => task.parentId === sid && task.wakeId === mark.wake && task.delivery === "delivered");
    if (!tasks.length) throw resumeError(409, "block_gone", "Its results are gone. Ask again in the chat.");
    answerBlock(session, id, "continue");
    keepBlockChoice(session, opts.app ? normalized : "");
    for (const task of tasks) task.tries = 0;
    changeSubagentTasks(tasks, { delivery: "pending", wakeId: "", model: modelSelection(specForChoice(AFTER_BLOCK_CHOICE)) });
    await persistSessionHistory(sid, session);
    goOnSoon(sid, session);
    return { state: state() };
  }
  const sent = rows.slice(0, at).findLast(opensTurn);
  if (!sent) throw resumeError(409, "block_gone", "The message is gone. Send it again.");
  const wanted = normalizeChatFiles(sent.files);
  const files = uploadsNamed(session, wanted);
  if (files.length < wanted.length && !mark.kind) {
    throw resumeError(409, "block_files_gone", "A file on that message is gone. Attach it and send again.");
  }
  const held = (session.resuming ||= new Set());
  held.add(id);
  const text = String(sent.content || "").trim();
  // Typed in the app: charged and answered like any app message. Any other
  // turn keeps the person it was for, and its reply goes where it was owed.
  const own = opts.app && !mark.owed && mark.by === senderKey(normalized);
  if (!own && session.status !== "running") session.ownerWork = mark.from?.duringOwnerWork === true;
  return {
    id,
    text: text === "(attachment)" ? "" : text,
    files,
    sent,
    kind: mark.kind,
    since: mark.since,
    threads: mark.threads,
    blockedOn: mark.model,
    chosen: true,
    owed: mark.owed === true,
    ui: own ? mark.ui : { client: originKind(session) || "agent", workspace: sessionWorkspace(session) },
    turn: own
      ? { app: true, modelChoice: AFTER_BLOCK_CHOICE }
      : { app: false, modelChoice: undefined, ...(asked ? { from: asked } : {}) },
    release: () => held.delete(id),
  };
}

/** In a chat app, the person it was for and Yan may answer. @param {BlockMark} mark @param {Session} session @param {import("./subagent-rules.js").PromptSender|undefined} who */
function mayAnswerBlock(mark, session, who) {
  if (!who) return false;
  return who.operator || samePerson(who, senderFromRecord(mark.from, session.guestCaller));
}

/** Somebody who writes something else has moved on. @param {Session} session @param {import("./subagent-rules.js").PromptSender} who */
function closeOldBlocks(session, who) {
  for (const { blocked } of session.messages || []) {
    if (blockIsOpen(blocked) && samePerson(who, senderFromRecord(blocked.from, session.guestCaller))) answerBlock(session, blocked.id, "skipped");
  }
}

/** @param {Session} session @param {{ name: string }[]} files */
function uploadsNamed(session, files) {
  return files
    .map((f) => (session.uploads || []).find((u) => u.name.toLowerCase() === f.name.toLowerCase()))
    .filter((f) => f !== undefined);
}

/**
 * The error row a Resume button names, and the message above it.
 * @param {Session} session
 * @param {string} id
 */
function findCutTurn(session, id) {
  const rows = session.messages || [];
  const failed = rows.findIndex((m) => m?.resume?.id === id);
  if (failed < 0) return null;
  const sent = rows.slice(0, failed).findLastIndex(opensTurn);
  return sent < 0 ? null : { failed: rows[failed], sent: rows[sent] };
}

/** The error goes. What the reply said so far stays. @param {Session} session @param {string} id */
function takeCutError(session, id) {
  const at = (session.messages || []).findIndex((m) => m?.resume?.id === id);
  if (at >= 0) session.messages.splice(at, 1);
}

/** @param {Session} session @param {ChatMessage} sent */
function keepReplySoFar(session, sent) {
  for (const row of replyBlock(session.messages, session.messages.indexOf(sent)).rows) row.kept = true;
}

/**
 * The reply goes on where it stopped. When somebody wrote after it, the message
 * and what it got so far move to the end, so the rest does not land in
 * another reply.
 * @param {Session} session
 * @param {ChatMessage|undefined} sent
 */
function moveResumedToEnd(session, sent) {
  const from = sent ? session.messages.indexOf(sent) : -1;
  if (from < 0) return;
  keepReplySoFar(session, sent);
  const { end } = replyBlock(session.messages, from);
  if (end === session.messages.length) return;
  const at = new Date().toISOString();
  const block = session.messages.splice(from, end - from);
  for (const row of block) row.at = at;
  session.messages.push(...block);
}

/** A newer message from the same person takes the button off their old errors. */
function closeOldErrors(session, asker) {
  const me = senderKey(asker);
  for (const row of session.messages || []) {
    // A new object, because clients are told about changes by comparing it.
    if (row.resume?.by === me && !row.resume.closed) row.resume = { ...row.resume, closed: true };
  }
}

/** Sends this process accepted, by the id the client made for each. */
/** @type {Map<string, Promise<any>>} */
const acceptedSends = new Map();
const ACCEPTED_SENDS_MAX = 500;

async function acceptMessage(
  sessionId,
  email,
  message,
  attachmentsRaw,
  uiContextRaw,
  interruptRaw,
  opts = {}
) {
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  const text = String(message || "").trim();
  const attachments = normalizeAttachments(attachmentsRaw, opts?.files);
  const uiContext = normalizeUiContext(uiContextRaw);
  const wantInterrupt = isTruthyFlag(interruptRaw);
  const again = opts?.resume || null;
  const known = again || opts?.resend || null;
  if (!sid || (!text && !attachments.length && !known?.files.length)) {
    const err = new Error("sessionId and message or attachments required");
    err.status = 400;
    throw err;
  }

  let session = sessions.get(sid);
  if (!session) {
    session = await hydrateAgentSession(sid, normalized, {
      workspace: focusWorkspace(uiContext?.workspace) || normalizeJypeWorkspace(uiContext?.workspace),
    });
  }
  if (!session) {
    const err = new Error("session not found");
    err.status = 404;
    throw err;
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }

  const mail = opts?.mail && typeof opts.mail === "object" ? opts.mail : null;
  const mentionForward = opts?.mentionForward === true;
  const appTurn = opts?.appTurn || null;
  const charges = opts?.charges || [];
  const sender = opts?.app ? normalized : String(opts?.sender || "");
  const speaker = mail || opts?.work ? null : opts?.speaker || accountSpeaker(appTurn?.email || sender);
  const asker = opts?.app ? normalized : String(opts?.asker || "");
  /** @type {ServerWork|null} */
  const work = opts?.work || null;
  // The caller took the idle slot already. A message that interrupts takes it back.
  const claim = String(opts?.claim || "");
  // Only a real pick is kept. A chat nobody picked for stays on its own model.
  if (appTurn?.spec && !again?.keepChoice) {
    // A subagent has one model, whoever picks it, so its next work runs on it too.
    if (isSubagentId(sid)) session.modelLock = choiceToLock(appTurn.choice);
    else session.modelChoices = { ...session.modelChoices, [appTurn.email]: appTurn.choice };
  }
  if (again?.chosen && !appTurn) keepBlockChoice(session);
  const newest = session.messages?.findLast((m) => !isSubagentRow(m));
  const reuseLastUser =
    opts?.reuseLastUser === true &&
    newest?.role === "user" &&
    String(newest.content || "").trim() === text;
  const mailEffects = incomingMailEffects(mail || work);
  const mailFrom = mail?.fromSessionId ? String(mail.fromSessionId) : "";
  // Who sent it, from what the server checked. A caller that knows passes it.
  // Mail is for whoever the thread that wrote it is working for.
  const mailThread = sessions.get(mailFrom);
  if (mailThread) restoreSender(mailThread);
  let sentBy =
    (work && opts.from) ||
    (mailThread && turnWork(mailThread).sender) ||
    opts?.from ||
    promptSender({
      email: normalized,
      guestCaller: session.guestCaller,
      fromApp: isUiChatClient(uiContext) || uiContext?.client === "voice",
      appEmail: appTurn?.email,
      channel: sessionHasChannel(session),
    });
  // Mail to someone's own thread goes on with what they asked for there.
  if (mailThread && !work && sentBy.operator && !session.ownerWork && !isSubagentId(sid)) {
    sentBy = withWriter(sentBy, promptSender({ email: session.email, guestCaller: session.guestCaller }));
  }
  if (!sentBy.place && !mail && !work) sentBy = { ...sentBy, place: placeOf(session, uiContext) };
  /** Everyone this turn is for. In a subagent at work, that is everyone who wrote to its work, this message too. */
  const asked = isSubagentId(sid) && latestTask(sid)?.status === "running" ? latestTask(sid) : { sender: sentBy, ownerWork: work?.ownerWork === true };
  if (asked.sender !== sentBy) noteWriterOf(asked, sentBy);
  const askers = asked.sender;
  const callerLines = guestCallerLines(askers.guest, guestPlace(session));
  const from = senderRecord(sentBy, work || mailFrom ? { via: "mail", agent: true } : { via: String(uiContext?.client || "") });
  const person = opts?.person || senderName(session, { app: appTurn, fromApp: isUiChatClient(uiContext), email: normalized });
  session.person ||= person;
  if (session.role === "router" && mail) {
    session.pendingMention = "";
    session.mentionRouted = true;
  } else if (session.role === "router" && !mentionForward) {
    if (!routerRetryingSameMention(session, text)) {
      await ensureMentionRouted(sid, session);
    }
    session.pendingMention = text;
    session.pendingApp = appTurn;
    session.pendingVoiceChoice = opts?.voiceChoice || null;
    session.pendingCharge = charges[0] || null;
    session.pendingSender = sender;
    session.pendingSpeaker = speaker;
    session.pendingPerson = person;
    session.pendingFrom = sentBy;
    const forwarded = String(opts?.mentionForwardText || "").trim();
    session.pendingForward = forwarded || text;
    session.mentionRouted = false;
    const client = String(uiContext?.client || "");
    const fromApp = client === "web" || client === "ios";
    session.mentionPostsToChannel = !fromApp || channelReplyStillOwed(session);
    if (session.voiceHistory === "router" || session.voiceHistory === "transcript") {
      session.mentionPostsToChannel = false;
    }
  }
  if (mailEffects.pin && pinEphemeralChatIfUiClient(session, uiContext, sid) && !again) {
    await showScheduledChat(session, sid);
  }
  noteDelegatedAppMessage(session, uiContext, mail);

  if (!Array.isArray(session.turnQueue)) session.turnQueue = [];
  if (!Array.isArray(session.uploads)) session.uploads = [];
  if (!Array.isArray(session.messages)) session.messages = [];

  // Claim the run slot early so concurrent idle POSTs queue instead of
  // both calling agent.send. Queued turns stay behind status === "running".
  // Hold-to-interrupt cancels the live run and does not use a queue slot.
  let willQueue = false;
  let claimedIdleSlot = false;
  let interrupting = false;
  let steered = false;
  // With only subagents left there is no reply to interrupt, and a cancel
  // would stop them. The message goes in the queue and that turn is let go.
  const mode = claim
    ? { willQueue: false, interrupt: false }
    : resolveIncomingTurnMode(session.status, wantInterrupt && !onlySubagentsLeft(session), queuedTurnCount(session));
  willQueue = mode.willQueue;
  interrupting = mode.interrupt;
  if (!willQueue && !interrupting) {
    session.status = "running";
    claimedIdleSlot = true;
  }

  // Cancel before the prompt is built. Otherwise the live @agent can deliver
  // while this clarification is still being assembled, or the prompt is
  // written as a later app turn and the chat never gets a reply.
  /** Nothing started. The slot goes back, unless a message took it. */
  const giveBack = () => {
    if (claim ? session.claim !== claim : !claimedIdleSlot && !interrupting) return;
    session.status = "idle";
    if (!claim) goOnSoon(sid, session);
  };
  if (interrupting) {
    session.claim = "";
    session.interrupting = true;
    try {
      steered = await endTurnForMessage(session, { adds: opts?.adds === true });
    } finally {
      session.interrupting = false;
    }
    // Mail that stops a turn takes over the reply that turn still owed.
    if (mailEffects.channel || mail) restoreOwedChannelDelivery(session);
  }

  session.lastUsedAt = Date.now();

  let newFiles;
  try {
    await hydrateUploads(session);
    newFiles = known ? known.files : await stageAttachments(session, sid, attachments);
  } catch (err) {
    giveBack();
    throw err;
  }
  const sessionFiles = session.uploads;
  const hasSessionFiles = sessionFiles.length > 0;
  const hasNewAttachments = newFiles.length > 0;
  const router = session.role === "router";
  // A shared chat keeps the account of whoever started it. The prompt is for
  // the person who wrote, or for Yan while Yan's request is unfinished.
  const ownerBusy = interrupting && session.ownerWork === true && !sentBy.operator;
  const account =
    router || sessionWorkspace(session) !== "jype" || (mailFrom && !work)
      ? normalized
      : (isSubagentId(sid) ? asked.ownerWork : sentBy.operator || ownerBusy || work?.ownerWork)
        ? YAN_EMAIL
        : (!askers.operator && askers.email) || jypeEmailForSlug(askers.guest?.slug) || normalized;
  const isOwner = account === YAN_EMAIL;

  let nowContext = null;
  if (isHomeUser(account)) {
    try {
      nowContext = await resolveNowScheduleContext(account);
    } catch (err) {
      console.error("[personal-agent] nowContext", err);
    }
  }

  let model;
  try {
    model = modelSelection(
      appTurn?.spec || (again?.chosen && specForChoice(AFTER_BLOCK_CHOICE)) || work?.model || guestTurnModelSpec(session, hasSessionFiles)
    );
  } catch (err) {
    giveBack();
    throw err;
  }
  if (isWriteSession(session)) {
    console.log(writeTurnModelLog(model, sessionFiles.length));
  }

  const promptSystem = router
    ? rolePrompt(session)
    : systemPrompt(account, {
        workspace: sessionWorkspace(session),
        origin: isWriteSession(session) ? "write" : "",
        earlierUpdates: !updatesAreChosen(session),
        channel: originKind(session) || session.place,
        callerRules: callerLines.length > 0,
        subagent: isSubagentId(sid),
      });
  const live = liveContextSections(
    nowContext,
    router ? null : uiContext,
    router ? "" : await buildYanLiveAppendix(account, nowContext?.timezone)
  );
  if (router) {
    live.schedule = "";
    live.client = "";
    live.appendix = "";
  }
  /** @type {string[]} */
  const channelParts = [];
  /** @type {string[]} */
  const promptParts = [];
  if (router) {
    const chatName =
      session.teamsOrigin?.chat ||
      session.imessageOrigin?.chat ||
      session.tiktokOrigin?.chat ||
      session.instagramOrigin?.chat ||
      "this chat";
    const where = session.teamsOrigin
      ? "Teams"
      : session.imessageOrigin
        ? "iMessage"
        : session.tiktokOrigin
          ? "TikTok"
          : session.instagramOrigin
            ? "Instagram"
            : "chat";
    const client = String(uiContext?.client || "");
    promptParts.push(`The people are in ${chatName} on ${where}.`);
    const roster = await threadRosterLines(session);
    promptParts.push(
      roster
        ? `Threads on this chat whose last work is less than 24 hours old:\n${roster}`
        : "No thread on this chat has worked in the last 24 hours."
    );
    const elsewhere = mail ? "" : redirectLines(sid, session);
    if (elsewhere) promptParts.push(`Work the person who wrote this mention started from another chat:\n${elsewhere}`);
    const showedThread =
      !mail &&
      Boolean(
        session.teamsOrigin ||
          session.imessageOrigin ||
          session.tiktokOrigin ||
          session.instagramOrigin
      );
    if (showedThread) {
      const preview = String(
        session.teamsOrigin?.threadPreview ||
          session.imessageOrigin?.threadPreview ||
          session.tiktokOrigin?.threadPreview ||
          session.instagramOrigin?.threadPreview ||
          ""
      );
      promptParts.push(routerThreadLines(preview));
      promptParts.push("");
    }
    if (mail) {
      promptParts.push(
        "This is mail from another thread, not a new mention. Do not post it, answer it, or start a thread for it."
      );
    } else if (client === "web" || client === "ios") {
      promptParts.push("This was typed in the app before the chat reply went out. Route it.");
    } else {
      promptParts.push(
        interrupting
          ? "This mention arrived while you were still routing. Route it."
          : "This is a mention. Route it."
      );
    }
    promptParts.push("");
  }
  if (work?.owed || again?.owed) armThreadDelivery(session);
  const imessageBlock = router
    ? ""
    : formatIMessageOriginBlock(session.imessageOrigin, {
    deliverFinal: Boolean(session.imessageDeliverFinal),
    guestCaller: askers.guest,
  });
  if (imessageBlock) {
    channelParts.push(imessageBlock);
  }
  const teamsBlock = router
    ? ""
    : formatTeamsOriginBlock(session.teamsOrigin, {
        deliverFinal: Boolean(session.teamsDeliverFinal),
        guestCaller: askers.guest,
      });
  if (teamsBlock) {
    channelParts.push(teamsBlock);
  }
  const tiktokBlock = router
    ? ""
    : formatTikTokOriginBlock(session.tiktokOrigin, {
        deliverFinal: Boolean(session.tiktokDeliverFinal),
        guestCaller: askers.guest,
        serverSends: work?.serverSends === true,
      });
  if (tiktokBlock) {
    channelParts.push(tiktokBlock);
  }
  let instagramBlock = "";
  if (!router && session.instagramOrigin) {
    const { formatInstagramOriginBlock } = await import("./instagram-mention.js");
    instagramBlock = formatInstagramOriginBlock(session.instagramOrigin, {
      deliverFinal: Boolean(session.instagramDeliverFinal),
      guestCaller: askers.guest,
      serverSends: work?.serverSends === true,
    }) || "";
  }
  if (instagramBlock) {
    channelParts.push(instagramBlock);
  }
  const scheduleLine = router
    ? ""
    : jypeScheduleLine(model, session.teamsOrigin);
  if (scheduleLine) {
    channelParts.push(scheduleLine);
  }
  if (!router && session.futureAgentRecord) {
    channelParts.push(
      formatScheduledSystemBlock(session.futureAgentRecord, { kickoff: false })
    );
  }
  if (!router && interrupting && !mentionForward && !ownerBusy && !opts?.adds) {
    promptParts.push(interruptClarificationNote(session.channelReplyOwed, steered), "");
  }
  if (opts?.note) promptParts.push(opts.note, "");
  const untold = router ? [] : subagentTasks((task) => task.parentId === sid && task.told === false);
  if (untold.length) promptParts.push(untoldNote(untold), "");
  if (mail && !router && !work) {
    promptParts.push(mailTurnNote(mail.fromSessionId, interrupting), "");
  }
  if (session.voiceMode) {
    // Sonnet is the voice on this call. It talks and does the work.
    promptParts.push(VOICE_TURN_NOTE, "");
  }
  if (session.voiceHistory === "thread") {
    for (const line of voiceThreadTurnLines()) {
      promptParts.push(line, "");
    }
  }
  if (
    session.role === "router" &&
    (session.voiceHistory === "router" || session.voiceHistory === "transcript") &&
    !mail
  ) {
    promptParts.push(
      VOICE_ROUTER_ROUTE_NOTE,
      ""
    );
  }
  if (!router) {
    promptParts.push(subagentTurnLine(sentBy, model), "");
  }
  const userPart = promptParts.length;

  if (hasSessionFiles) {
    promptParts.push(
      "",
      hasNewAttachments
        ? "Files in this chat, on disk at these paths:"
        : "Files sent earlier in this chat, still on disk at these paths. Do not ask for them again:"
    );
    for (const f of sessionFiles) {
      const tag = newFiles.some((n) => n.relPath === f.relPath)
        ? " [new this turn]"
        : " [earlier in this chat]";
      promptParts.push(
        `- ${f.name} (${f.mimeType}, ${f.bytes} bytes)${tag} → ${f.relPath}`
      );
    }
    promptParts.push(
      `To keep a file with a class, todo, date, or project, read ${PERSONAL_SKILL_PATHS.homeDashboard}, Chat attachments. It has the commands to store a file and to submit it to Canvas. Submit only when they ask to turn in, submit, or upload it. "Save this" and "put this in" only store it. Ask only when the assignment is unclear.`
    );
  }

  // The server's own lines go above what someone else wrote.
  const theirs = !router && (!sentBy.operator || Boolean(mailFrom) || Boolean(work));
  const said = text || "(no text — see attachments)";
  const userLines = ["User:", theirs ? quoteLines(said) : said];
  const bareTurn = promptParts.join("\n");
  if (!theirs) promptParts.splice(userPart, 0, ...userLines);
  else promptParts.push(...(hasSessionFiles ? [""] : []), ...userLines);

  const promptPlan = {
    system: promptSystem,
    channel: channelParts.join("\n\n"),
    live,
    turn: promptParts.join("\n"),
    // A thread that was moved needs the lines of its new chat.
    verbatim: mentionForward && !opts?.note,
    rules: router ? "" : [...callerLines, ...alongsideLines(session, askers, callerLines)].join("\n"),
  };
  const prompt = composeTurnPrompt(promptPlan, null, null).text;

  /** @type {{ data: string, mimeType: string }[]} */
  const images = [];
  const imageSources = hasNewAttachments ? newFiles : sessionFiles;
  if (imageSources.length) {
    const { readFile, access } = await import("node:fs/promises");
    for (const f of imageSources) {
      if (!f.isImage || images.length >= 5) continue;
      try {
        await access(f.absPath, fsConstants.R_OK);
        const diskBuf = await readFile(f.absPath);
        if (diskBuf.length > MAX_GROK_IMAGE_BYTES) continue;
        images.push({
          data: diskBuf.toString("base64"),
          mimeType: f.mimeType === "image/jpg" ? "image/jpeg" : f.mimeType,
        });
      } catch {
        /* skip missing */
      }
    }
  }

  const files = chatFilesForBubble(newFiles);
  // The rows of the results are what the chat shows of a wake.
  const bubble = work?.wake ? "" : String(text || "").trim();
  /** @type {TurnOpts} */
  const turnOpts = {
    prompt,
    promptPlan,
    promptSender: askers,
    from,
    ...(sessionHasChannel(session) && !isUiChatClient(uiContext) && !mailFrom && !work && !appTurn ? { mention: true } : {}),
    subagentLimits: senderLimitLines(session, askers, normalized),
    images,
    model,
    normalized,
    nowContext,
    attachmentCount: newFiles.length,
    sessionAttachmentCount: sessionFiles.length,
    bubble,
    files,
    interrupted: interrupting,
    voiceUtteranceId: uiContext?.voiceUtteranceId
      ? String(uiContext.voiceUtteranceId)
      : "",
    ...(mailFrom ? { mailFrom } : {}),
    ...(work ? { work } : {}),
    ...(untold.length ? { untold } : {}),
    ...(appTurn ? { app: appTurn } : {}),
    ...(charges.length ? { charges: [...charges] } : {}),
    ...(sender ? { sender } : {}),
    ...(speaker ? { speaker } : {}),
    ...(asker ? { asker, ui: sentPage(uiContextRaw) } : {}),
    ...(again
      ? {
          resume: {
            kind: again.kind,
            since: again.since,
            threads: again.threads,
            sent: again.sent,
            // After a safeguard, the other model gets the whole message again.
            ...(again.chosen ? { chosen: true, blockedOn: again.blockedOn } : { bareTurn }),
          },
        }
      : {}),
  };
  // Before the transcript is saved. A restart matches the two by chat.
  if (charges.length) await noteMentionCharges(charges, { sessionId: sid });
  // No awaits from here to the start of the turn.
  if (claim && (session.claim !== claim || sessions.get(sid) !== session)) throw new Error("another message took its place");
  if (opts?.begin && !opts.begin()) {
    giveBack();
    return { ok: false, sessionId: sid };
  }
  if ((mailEffects.channel || work?.owed || (mail && interrupting)) && session.role !== "router") {
    claimChannelDelivery(session, turnOpts);
  }

  if (mailEffects.focus && claimsChatFocus(session)) {
    activeByEmail.set(focusKey(normalized, sessionWorkspace(session)), sid);
  }

  if (interrupting) session.status = "running";
  // The run it was going to wait behind can end while this message is being
  // prepared. Nothing would start a turn queued after that.
  if (willQueue && session.status !== "running" && !queuedTurnCount(session)) {
    session.status = "running";
    willQueue = false;
  }

  if (again) {
    if (again.chosen) answerBlock(session, again.id, "continue");
    else takeCutError(session, again.id);
    // It opens the session that did the work, not a new one.
    if (again.kind && session.cursorAgentId) session.freshAgent = false;
  } else if (asker && !opts?.resend) closeOldErrors(session, asker);
  if (!again && !mail && !work && !opts?.resend && !reuseLastUser) closeOldBlocks(session, sentBy);
  if (isSubagentId(sid) && !work && !(opts?.resend && latestTask(sid)?.status === "running")) {
    noteTypedToSubagent(sid, session, { sentBy, from, person, live: !claimedIdleSlot && !claim, model: appTurn?.spec, text: text || files.map((f) => f.name).join(", ") });
  }
  if (offersResume(session, turnOpts)) {
    // On disk before the message is in the chat, so no crash can hide it.
    turnOpts.openId = opts?.openId || randomUUID();
    noteOpenTurn({
      id: turnOpts.openId,
      sessionId: sid,
      email: session.email,
      workspace: sessionWorkspace(session),
      sender: asker,
      text: bubble,
      files,
      chargeId: appTurn?.chargeId,
      choice: appTurn?.choice || null,
      queued: willQueue,
      ui: uiContextRaw && typeof uiContextRaw === "object" ? uiContextRaw : null,
      root: session.historyRoot,
      ...(opts?.resend ? { resent: true } : {}),
      ...(again
        ? { resumes: true, kind: again.kind, since: again.since, threads: again.threads }
        : {}),
    });
  }
  if (willQueue) {
    // Keep queued user bubbles out of session.messages until their turn
    // starts, so assistant replies stay interleaved (u1,a1,u2,a2,…).
    turnOpts.queueId = randomUUID();
    session.turnQueue.push(turnOpts);
    if (turnOpts.voiceUtteranceId) {
      bindVoiceUtterance(turnOpts.voiceUtteranceId, { turnOpts, userMessage: null });
    }
    persistSessionHistory(sid, session);
    notifyHomeClients(normalized, "change", {
      source: "agent",
      sessionId: sid,
      status: "running",
      queued: true,
      queueLength: queuedTurnCount(session),
    });
    releaseHeldTurn(session);
  } else {
    /** @type {{ files: { name: string, mimeType: string }[], scratch?: boolean, wake?: boolean, mailFrom?: string, from?: import("./message-sender.js").MessageSender }} */
    const stamped = { files, from: midWorkRecord(session, from), ...(work?.wake ? { scratch: true, wake: true } : {}) };
    if (mailFrom) stamped.mailFrom = mailFrom;
    /** @type {ChatMessage|undefined} */
    let wakeRow;
    if (again) moveResumedToEnd(session, again.sent);
    else if (!reuseLastUser) {
      const userRow = stampMessage(
        "user",
        bubble || (files.length || work?.wake ? "" : "(attachment)"),
        null,
        stamped
      );
      session.messages.push(userRow);
      if (work?.wake) wakeRow = userRow;
      if (turnOpts.voiceUtteranceId) {
        bindVoiceUtterance(turnOpts.voiceUtteranceId, { turnOpts, userMessage: userRow });
      }
    }
    // Awaited so a brand-new chat's .md exists before the 202 and the SSE
    // change; a /chats refresh right after send must already list it.
    const { stops } = session;
    await persistSessionHistory(sid, session);
    if (claim && session.claim !== claim) {
      if (work?.wake) session.messages = session.messages.filter((m) => m !== wakeRow);
      throw new Error("another message took its place");
    }
    if (session.stops !== stops) {
      closeOpenTurn(turnOpts.openId);
      await settleAppTurn(appTurn, { answered: false });
      await settleMentions(turnOpts.charges);
    } else {
      session.workingLabel = WORKING_LABEL_DEFAULT;
      notifyHomeClients(normalized, "change", {
        source: "agent",
        sessionId: sid,
        status: "running",
        workingLabel: session.workingLabel,
      });
      kickoffTurn(sid, session, turnOpts);
    }
  }

  if (opts?.sync) {
    return {
      ...syncedState(sid, session, opts.sync, { always: true }),
      queued: willQueue,
      attachmentCount: newFiles.length,
    };
  }
  return {
    ok: true,
    sessionId: sid,
    status: session.status,
    queued: willQueue,
    queueLength: queuedTurnCount(session),
    ...subagentState(session),
    messages: snapshotMessages(session),
    workingLabel: session.workingLabel || null,
    // Keep content null while running — clients poll /agent/state.
    content: null,
    attachmentCount: newFiles.length,
    sessionAttachmentCount: sessionFiles.length,
    nowContext: nowContext
      ? {
          inClass: nowContext.inClass,
          currentClass: nowContext.currentClass,
          dateKey: nowContext.dateKey,
          localTime: nowContext.localTime,
        }
      : null,
  };
}

/**
 * Pull a waiting turn out of the queue and run it now.
 * Cancels the live turn when one is running. Other queued turns stay behind it.
 * @param {string} sessionId
 * @param {string} email
 * @param {unknown} queueIdRaw
 */
export async function promoteQueuedTurn(sessionId, email, queueIdRaw, opts = {}) {
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  const queueId = String(queueIdRaw || "").trim();
  if (!sid || !queueId) {
    const err = new Error("sessionId and queueId required");
    err.status = 400;
    throw err;
  }

  const session = sessions.get(sid);
  if (!session) {
    const err = new Error("session not found");
    err.status = 404;
    throw err;
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }

  if (!Array.isArray(session.turnQueue)) session.turnQueue = [];
  const queued = session.turnQueue.some((turn) => turn && turn.queueId === queueId);
  if (!queued) {
    const err = new Error("queued message not found");
    err.status = 404;
    throw err;
  }

  if (onlySubagentsLeft(session)) {
    // Nothing to interrupt. It goes to the front, and the held turn lets go.
    const next = detachQueuedTurn(session, queueId);
    if (next) session.turnQueue.unshift(next);
    releaseHeldTurn(session);
    if (opts?.sync) return { ...syncedState(sid, session, opts.sync, { always: true }), queued: true };
    return {
      ok: true,
      sessionId: sid,
      status: "running",
      queued: true,
      queueLength: queuedTurnCount(session),
      ...subagentState(session),
      messages: snapshotMessages(session),
      workingLabel: session.workingLabel || null,
      content: null,
    };
  }

  const wasRunning = session.status === "running";
  // Block the live turn's finish path from also shifting the queue.
  if (wasRunning) session.interrupting = true;
  const turn = detachQueuedTurn(session, queueId);
  if (!turn) {
    if (wasRunning) session.interrupting = false;
    const err = new Error("queued message not found");
    err.status = 404;
    throw err;
  }

  if (wasRunning) {
    let steered = false;
    try {
      steered = await endTurnForMessage(session);
    } finally {
      session.interrupting = false;
    }
    const owed = session.channelReplyOwed || "";
    // Someone else's message in the middle of Yan's work is not the new job.
    const newJob = !session.ownerWork || turn.promptSender?.operator === true;
    turn.prompt = rewritePromptForOwedChannel(turn.prompt, owed);
    if (newJob) turn.prompt = withInterruptNote(turn.prompt, owed, steered);
    if (turn.promptPlan) {
      const plan = turn.promptPlan;
      plan.channel = rewritePromptForOwedChannel(plan.channel, owed);
      if (newJob) plan.turn = withInterruptNote(`\n\n${plan.turn}`, owed, steered).replace(/^\n\n/, "");
    }
    if (owed) handOffOwedChannel(session, turn);
    turn.interrupted = true;
  }

  session.lastUsedAt = Date.now();
  appendPromotedUserMessage(session, turn);
  persistSessionHistory(sid, session);
  session.workingLabel = WORKING_LABEL_DEFAULT;
  notifyAgentClients(session, normalized, {
    source: "agent",
    sessionId: sid,
    status: "running",
    workingLabel: session.workingLabel,
  });
  kickoffTurn(sid, session, turn);

  if (opts?.sync) return { ...syncedState(sid, session, opts.sync, { always: true }), queued: false };
  return {
    ok: true,
    sessionId: sid,
    status: "running",
    queued: false,
    queueLength: queuedTurnCount(session),
    ...subagentState(session),
    messages: snapshotMessages(session),
    workingLabel: session.workingLabel || null,
    content: null,
  };
}

/**
 * Worker restart and the one-hour idle prune drop the in-memory session.
 * The transcript is still on disk. A state poll that 404s makes the app
 * wipe the open chat, so load the file instead of creating an agent.
 * The agent is created on the next send.
 * @param {string} sid
 * @param {string} email
 * @param {{ workspace?: string, root?: string, moving?: boolean }} [opts] moving: a subagent's file is read in the place it moves out of
 */
async function hydrateAgentSession(sid, email, opts = {}) {
  const normalized = canonicalizeEmail(email);
  const live = sessions.get(sid);
  if (live) return live;
  const hintedFocus = focusWorkspace(opts.workspace);
  const hinted = hintedFocus === WRITE_WORKSPACE ? "" : normalizeJypeWorkspace(opts.workspace);
  /** @type {string[]} */
  const workspaces = [];
  if (hinted) workspaces.push(hinted);
  if (!workspaces.includes("")) workspaces.push("");
  if (!workspaces.includes("jype")) workspaces.push("jype");
  let loaded = null;
  for (const ws of workspaces) {
    if (!opts.moving && subagentIsElsewhere(sid, normalized, ws)) continue;
    loaded = await loadChatHistory({
      email: normalized,
      sessionId: sid,
      workspace: ws,
      root: opts.root,
    });
    if (loaded) break;
  }
  if (!loaded) return null;
  const again = sessions.get(sid);
  if (again) return again;
  const loadedIsWrite =
    sanitizeChatOrigin(loaded.origin) === "write" ||
    loaded.modelLock === WRITE_MODEL_LOCK;
  const workspace = loadedIsWrite
    ? WRITE_WORKSPACE
    : normalizeJypeWorkspace(loaded.workspace || hinted);
  const messages = (loaded.messages || []).map((m) => messageFromHistory(m));
  applySendEventTimes(messages, loadT3ChatSendEvents(loaded.cursorAgent || ""));
  const role = loaded.role || "";
  const session = {
    agent: null,
    email: normalized,
    workspace,
    person: personOfChat({ ...loaded, email: normalized }),
    starter: resolveChatStarter({
      workspace,
      email: normalized,
      starter: loaded.starter,
      firstUserMessage: messages.find((m) => m.role === "user")?.content,
    }),
    createdAt: Date.parse(loaded.started) || Date.now(),
    lastUsedAt: Date.now(),
    uploads: [],
    uploadDirRel: chatUploadDir(normalized, workspace, sid),
    messages,
    status: "idle",
    workingLabel: null,
    runPromise: null,
    turnQueue: [],
    replayUiTranscript: true,
    imessageOrigin: null,
    imessageDeliverFinal: false,
    teamsOrigin: null,
    teamsDeliverFinal: false,
    tiktokOrigin: null,
    tiktokDeliverFinal: false,
    instagramOrigin: null,
    instagramDeliverFinal: false,
    guestCaller: null,
    ephemeralPinned:
      role === "router" || role === "thread"
        ? !loaded.ephemeral
        : workspace === "jype"
          ? true
          : !loaded.ephemeral,
    appSpoke: delegatedAppSpokeFromHistory(loaded),
    role,
    cursorAgentId: loaded.cursorAgent || "",
    routerSessionId: loaded.routerSession || "",
    modelLock: loadedIsWrite ? WRITE_MODEL_LOCK : loaded.modelLock || "",
    origin: loadedIsWrite ? "write" : "",
    writePage: loaded.writePage || "",
    writeBatch: loaded.writeBatch || "",
    modelChoices: loaded.modelChoices,
    routerKey: loaded.routerKey || "",
    relayOrigin: loaded.relayOrigin || null,
    threadSessionIds: Array.isArray(loaded.threads) ? [...loaded.threads] : [],
    listTitle: loaded.title || "",
    voiceHistory: loaded.voice || "",
    voiceKeep: loaded.voice === "thread" ? loaded.ephemeral === false : false,
  };
  applyStoredThreadChannel(session, loaded.channelOrigin);
  if (opts.root) session.historyRoot = opts.root;
  if (isSubagentId(sid)) {
    const task = latestTask(sid);
    session.parentSessionId = loaded.subagentOf || task?.parentId || "";
    session.place = task?.place || "";
    session.guestCaller = task?.guest || task?.sender?.guest || null;
    await nameParent(session);
  }
  if (loaded.scheduled) {
    session.scheduled = true;
    session.scheduledRunAt = loaded.scheduledRunAt || "";
    session.scheduledStatus = loaded.scheduledStatus || "pending";
    session.forceGrok = false;
    session.modelLock = session.modelLock || "sonnet";
    const record = await readFutureAgent(sid, { root: opts.root }).catch(() => null);
    session.guestCaller ||= scheduledGuest(record);
  }
  if (
    session.role === "router" &&
    session.routerKey &&
    !session.imessageOrigin &&
    !session.teamsOrigin &&
    !session.tiktokOrigin &&
    !session.instagramOrigin
  ) {
    const row = await readRouter(session.routerKey);
    if (row?.origin) applyStoredChannelOrigin(session, row.platform || "", row.origin);
  }
  if (session.role === "router") {
    await registerCallingThread(
      session.teamsOrigin || session.imessageOrigin || session.tiktokOrigin || session.instagramOrigin
    ).catch((err) => {
      console.error("[personal-agent] calling thread", err);
    });
  }
  const raced = sessions.get(sid);
  if (raced) return raced;
  session.waitingOnThreads = threadsWorking(session);
  sessions.set(sid, session);
  chatEvents.baseline(session);
  return session;
}

/** Its parent's name, for the way back. The title job can have changed it. @param {Session} child */
async function nameParent(child) {
  const id = child.parentSessionId || "";
  const parent = await loadChatHistory({
    email: child.email,
    sessionId: id,
    workspace: chatFileWorkspace(child.workspace),
    root: child.historyRoot,
  }).catch(() => null);
  child.parentTitle = parent?.title || sessions.get(id)?.listTitle || child.parentTitle || "";
  // A record from before December 29, 2026 does not say whose thread it is.
  child.guestCaller ||= sessions.get(id)?.guestCaller || parent?.channelOrigin?.guest || null;
}

/** Running or queued turns across every chat. Worker /health reports it. */
export function busySessionCount() {
  let n = 0;
  for (const s of sessions.values()) {
    if (mainWorks(s) || (s.turnQueue || []).length > 0) n += 1;
  }
  return n;
}

/**
 * @param {string} sessionId
 * @param {string} email
 */
export async function getAgentState(sessionId, email, opts = {}) {
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  if (!sid) {
    const err = new Error("sessionId required");
    err.status = 400;
    throw err;
  }
  let session = sessions.get(sid);
  if (!session) {
    session = await hydrateAgentSession(sid, normalized, opts);
  }
  if (!session) {
    const err = new Error("session not found");
    err.status = 404;
    throw err;
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  session.lastUsedAt = Date.now();
  if (opts.sync) {
    checkTailSoon(sid, session);
    return syncedState(sid, session, opts.sync);
  }
  if (session.status !== "running") {
    const added = syncProjectedTail(session);
    session.projectedTailSynced = true;
    if (added) await persistSessionHistory(sid, session);
  }
  /** @type {Record<string, unknown>} */
  const out = {
    ok: true,
    sessionId: sid,
    status: shownStatus(session),
    workingLabel: shownWorkingLabel(session),
    messages: snapshotMessages(session),
    queueLength: queuedTurnCount(session),
    ...subagentState(session),
  };
  if (out.status !== "running" && session.lastResult?.content) {
    out.content = session.lastResult.content;
  }
  const navigate = sessionNavigatePayload(session);
  if (navigate) out.navigate = navigate;
  if (isWriteSession(session)) {
    out.origin = "write";
    out.workspace = WRITE_WORKSPACE;
    out.modelLock = WRITE_MODEL_LOCK;
    if (session.writePage) out.writePage = session.writePage;
    if (session.writeBatch) out.writeBatch = session.writeBatch;
    if (session.writeNotebook) out.notebookId = session.writeNotebook;
    if (session.writeSection) out.sectionId = session.writeSection;
  }
  return out;
}

/**
 * @param {string} email
 */
export function getActiveAgent(email, opts = {}) {
  const focus = focusWorkspace(opts.workspace);
  const accessWorkspace = focus === WRITE_WORKSPACE ? "" : focus;
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, accessWorkspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const key = focusKey(normalized, focus);
  const sid = activeByEmail.get(key) || null;
  if (!sid) {
    return { ok: true, sessionId: null, status: null, messages: [] };
  }
  const session = sessions.get(sid);
  if (!session) {
    activeByEmail.delete(key);
    return { ok: true, sessionId: null, status: null, messages: [] };
  }
  session.lastUsedAt = Date.now();
  if (opts.sync) {
    checkTailSoon(sid, session);
    return { ...syncedState(sid, session, opts.sync), ...(agentIsCold(session) ? { cold: true } : {}) };
  }
  /** @type {Record<string, unknown>} */
  const out = {
    ok: true,
    sessionId: sid,
    status: shownStatus(session),
    workingLabel: shownWorkingLabel(session),
    messages: snapshotMessages(session),
    queueLength: queuedTurnCount(session),
    ...subagentState(session),
    content:
      shownStatus(session) !== "running" && session.lastResult?.content
        ? session.lastResult.content
        : null,
  };
  const navigate = sessionNavigatePayload(session);
  if (navigate) out.navigate = navigate;
  return out;
}

/**
 * Threads that still have work (running or queued) and that the chat UI lists.
 * The iOS Live Activity shows exactly these. A thread no list shows, such as a
 * mention's router or a future agent scheduled as hidden, is left out however
 * long it runs. See chatIsListed.
 * @param {string} email
 */
export async function getRunningAgents(email, opts = {}) {
  const workspace = normalizeJypeWorkspace(opts.workspace);
  const normalized = canonicalizeEmail(email);
  if (!canUseAgent(normalized, workspace)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  /** @type {{ sessionId: string, status: string, workingLabel: string, queueLength: number, lastUsedAt: number }[]} */
  const live = [];
  for (const [sid, session] of sessions) {
    if (workspace === "jype") {
      if (sessionWorkspace(session) !== "jype") continue;
    } else if (session?.email !== normalized || sessionWorkspace(session) === "jype") {
      continue;
    }
    if (!showsWork(session)) continue;
    live.push({
      sessionId: sid,
      status: shownStatus(session),
      workingLabel:
        shownStatus(session) === "running"
          ? shownWorkingLabel(session) || WORKING_LABEL_DEFAULT
          : "Queued",
      queueLength: queuedTurnCount(session),
      lastUsedAt: session.lastUsedAt || session.createdAt || 0,
    });
  }
  live.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  const workingIds = new Set(live.map((row) => row.sessionId));
  const chats = live.length
    ? await listChatHistory({
        email: normalized,
        workingIds,
        scheduledIds: scheduledRunIds(normalized),
        frequentIds: await frequentCheckIds({ root: opts.root }),
        workspace,
        anyList: true,
        root: opts.root,
      })
    : [];
  const chatById = new Map(chats.map((row) => [String(row.sessionId || ""), row]));
  return {
    ok: true,
    agents: live.filter((row) => chatById.has(row.sessionId)).map((row) => {
      const chat = chatById.get(row.sessionId);
      const raw = String(chat.title || chat.preview || "").trim();
      return {
        sessionId: row.sessionId,
        title: raw || "Chat",
        ...(chat.starter ? { starter: chat.starter } : {}),
        workingLabel: row.workingLabel,
        status: row.status,
        queueLength: row.queueLength,
      };
    }),
  };
}

/**
 * @param {string} sessionId
 * @param {string} email
 */
export async function stopAgent(sessionId, email, opts = {}) {
  const workspace = normalizeJypeWorkspace(opts.workspace);
  const normalized = canonicalizeEmail(email);
  const sid = String(sessionId || "").trim();
  const session = sessions.get(sid);
  if (isSubagentId(sid)) return stopSubagent(sid, normalized, workspace);
  const key = focusKey(normalized, workspace || sessionWorkspace(session));
  if (!session) {
    if (activeByEmail.get(key) === sid) {
      activeByEmail.delete(key);
    }
    notifyHomeClients(normalized, "change", {
      source: "agent",
      sessionId: sid || null,
      status: "stopped",
      ...(workspace ? { workspace } : {}),
    });
    return { ok: true, stopped: false };
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  await stopSession(sid, session, normalized);
  return { ok: true, stopped: true };
}

/** Its chat stays open, and its parent goes on without it. @param {string} sid @param {string} email @param {string} workspace */
async function stopSubagent(sid, email, workspace) {
  const session = await hydrateAgentSession(sid, email, { workspace });
  if (!session) return { ok: true, stopped: false };
  if (!canAccessSession(session, email)) throw Object.assign(new Error("forbidden"), { status: 403 });
  return { ok: true, stopped: await cancelSubagent(sid) };
}

/**
 * Stop a chat and its subagents, and for a router the threads it started.
 * @param {string} sid
 * @param {Session} session
 * @param {string} email
 */
async function stopSession(sid, session, email) {
  const run = session.activeRun;
  // Before the chat goes, so its file says that they were stopped.
  changeSubagentTasks(waitingResults(sid), { delivery: "dropped", told: false, wakeId: "" });
  const helpers = runningSubagents(sid).map((task) => cancelSubagent(task.childId, { wake: false }));
  const threads = (session.threadSessionIds || [])
    .map((id) => /** @type {const} */ ([id, sessions.get(id)]))
    .filter(([id, thread]) => id !== sid && thread && sessionHasBackgroundWork(thread));
  // Off the list first, so nothing restarts it and its turn ends without a reply.
  const gone = disposeSession(sid, async () => {
    // Closing the thread is not enough. T3 will not archive one whose
    // delegates are running, so they would go on.
    if (run && typeof run.cancel === "function") await run.cancel().catch(() => {});
  });
  forgetDelegateWatch(sid);
  notifyHomeClients(email, "change", {
    source: "agent",
    sessionId: sid,
    status: "stopped",
    ...(sessionWorkspace(session) ? { workspace: sessionWorkspace(session) } : {}),
  });
  touchRouterChat(session);
  await Promise.all([
    gone,
    ...helpers,
    ...threads.map(([id, thread]) => stopSession(id, /** @type {Session} */ (thread), thread.email || email)),
  ]);
  if (session.scheduledWaits) await endScheduledRun(sid, session);
}

const futureAgents = createFutureAgentScheduler({
  start: startScheduledTurn,
  busy: (sid) => {
    const live = sessions.get(sid);
    return live?.status === "running" ? live.runPromise : null;
  },
});

/** After a good run of a repeat. @param {object} record */
async function continueRepeatedFutureAgent(record) {
  const next = await nextRepeatRun(record);
  return next && futureAgents.scheduleNext(next, scheduleFutureAgentLive);
}

/**
 * Schedule from a live session or the local socket. Arms the timer and
 * tells open history drawers the thread exists.
 *
 * `thread` is the T3 thread it was scheduled from. The run belongs to whoever
 * that thread belongs to, and it says who directed the turn it comes from. A
 * shell command cannot say who asked, but the chat it ran in can.
 */
export async function scheduleFutureAgentLive({ thread, ...input }) {
  const person = (await personOfThread(thread).catch(() => "")) || input.person;
  const workspace = normalizeJypeWorkspace(input.workspace);
  if (thread) {
    delete input.askedBy;
    const live = [...sessions.values()].find((row) => row.cursorAgentId === thread);
    // A chat that was loaded again does not know yet who wrote last.
    if (live) restoreSender(live);
    // A delegate, or a thread from before a restart.
    const noted = live ? null : await askerOfThread(thread).catch(() => null);
    const by = live ? scheduledFor(live, workspace) : noted ? scheduledForNote(noted, workspace) : null;
    if (by) {
      input.askedBy = by.askedBy;
      // Only Yan's own turn can name another account. A chat everyone shares has no personal one.
      if (!by.askedBy.owner && by.email) input.email = by.email;
    } else {
      // Yan's own T3 threads have Yan's name on file. A thread with nothing on file is anyone's.
      const turn = readVaultAccess(thread, process.env.VAULT_ACCESS_DIR || undefined);
      const other = person && person !== personFromEmail(YAN_EMAIL) ? person : turn === "other" || !person ? UNKNOWN_NAME : "";
      if (other && turn !== "owner") input.askedBy = { name: other };
    }
  }
  const result = await scheduleFutureAgent({ ...input, person });
  futureAgents.arm(result.record);
  notifyScheduledThread(
    result.record.email,
    result.record.workspace,
    result.sessionId,
    "idle"
  );
  return result;
}

/**
 * A repeat whose last run failed goes on, with everything from its record, who
 * asked for it included. Null when its next run is there already.
 * @param {string} sessionId the run that failed
 * @param {{ root?: string }} [opts]
 */
export async function restartFutureAgentLive(sessionId, { root } = {}) {
  const record = await readFutureAgent(sessionId, { root });
  if (record?.status !== "failed" || !record.repeatMinutes) {
    throw Object.assign(new Error("that is not a repeating agent whose run failed"), { status: 400 });
  }
  const next = await nextRepeatRun(record, { root, now: Date.now() + 60_000 });
  return next && scheduleFutureAgentLive({ ...next, root });
}

/**
 * @param {string} sessionId
 * @param {{ model?: string, effort?: string, repeatMinutes?: number, history?: string }} changes
 * @param {Session|null} [session] the chat that asks. The local socket has none.
 */
export async function updateFutureAgentLive(sessionId, changes, session = null) {
  const sid = String(sessionId || "").trim();
  const record = await readFutureAgent(sid);
  if (session && record && !canManageFutureAgent(record, session)) {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  }
  const result = await updateFutureAgent(sid, changes);
  if (record && changes?.history) {
    const live = sessions.get(sid);
    notifyScheduledThread(record.email, record.workspace, sid, live ? shownStatus(live) : "idle");
  }
  return result;
}

/**
 * @param {string} sessionId
 * @param {Session|null} [session]
 */
export async function cancelFutureAgentLive(sessionId, session = null) {
  const sid = String(sessionId || "").trim();
  const record = await readFutureAgent(sid);
  if (!record) {
    const err = new Error("scheduled agent not found");
    err.status = 404;
    throw err;
  }
  if (session && !canManageFutureAgent(record, session)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const result = await futureAgents.cancel(sid);
  notifyScheduledThread(record.email, record.workspace, sid, "idle");
  return result;
}

/**
 * @param {Session} session
 * @param {object} record
 * @param {boolean} kickoff
 */
async function scheduledTurnPrompt(session, record, kickoff) {
  const email = record?.email || session.email;
  const workspace = record?.workspace || sessionWorkspace(session);
  let nowContext = null;
  if (isHomeUser(email)) {
    try {
      nowContext = await resolveNowScheduleContext(email);
    } catch (err) {
      console.error("[future-agents] nowContext", err);
    }
  }
  const model = scheduledAgentModelSpec(record);
  const sentBy = scheduledRunSender(record, email);
  const { guest } = sentBy;
  /** @type {string[]} */
  const parts = [
    systemPrompt(email, { workspace, earlierUpdates: !updatesAreChosen(session), channel: originKind(session), callerRules: Boolean(sentBy.guest) }),
    "",
    formatLiveContextBlock(
      nowContext,
      {},
      await buildYanLiveAppendix(email, nowContext?.timezone)
    ),
  ];
  if (kickoff && record.origin?.kind === "teams") {
    session.teamsDeliverFinal = true;
  }
  if (kickoff && record.origin?.kind === "imessage") {
    session.imessageDeliverFinal = true;
  }
  if (kickoff && record.origin?.kind === "tiktok") {
    session.tiktokDeliverFinal = true;
  }
  if (kickoff && record.origin?.kind === "instagram") {
    session.instagramDeliverFinal = true;
  }
  const imessageBlock = formatIMessageOriginBlock(session.imessageOrigin, {
    deliverFinal: Boolean(session.imessageDeliverFinal),
    guestCaller: guest,
  });
  if (imessageBlock) parts.push("", imessageBlock);
  const teamsBlock = formatTeamsOriginBlock(session.teamsOrigin, {
    deliverFinal: Boolean(session.teamsDeliverFinal),
    guestCaller: guest,
  });
  if (teamsBlock) parts.push("", teamsBlock);
  const tiktokBlock = formatTikTokOriginBlock(session.tiktokOrigin, { guestCaller: guest, serverSends: kickoff });
  if (tiktokBlock) parts.push("", tiktokBlock);
  if (session.instagramOrigin) {
    const { formatInstagramOriginBlock } = await import("./instagram-mention.js");
    const instagramBlock = formatInstagramOriginBlock(session.instagramOrigin, { guestCaller: guest, serverSends: kickoff });
    if (instagramBlock) parts.push("", instagramBlock);
  }
  parts.push("", formatScheduledSystemBlock(record, { kickoff }));
  if (kickoff) {
    parts.push(
      "",
      "It is now the scheduled time. Do the task. The first user message is already in the thread."
    );
  }
  const from = senderRecord(sentBy, { via: "schedule", agent: true });
  // The other channel blocks carry these for a guest.
  if (guest && !originKind(session)) parts.push("", ...guestCallerLines(guest, guestPlace(session)));
  if (sentBy.alongside) parts.push("", ...alongsideLines(session, sentBy, guest ? guestCallerLines(guest, guestPlace(session)) : []));
  parts.push("", subagentTurnLine(sentBy, model), "", senderLine(from));
  const subagentLimits = senderLimitLines(session, sentBy, email);
  return { prompt: parts.join("\n"), nowContext, model, promptSender: sentBy, from, subagentLimits };
}

/**
 * Model for a future-agent kickoff.
 * Sonnet medium unless the record names another. Throws on a model it does not
 * know, and the run is marked failed.
 * @param {object|null|undefined} record
 */
export function scheduledAgentModelSpec(record) {
  return specForChoice(futureAgentChoice(record));
}

/**
 * Lock stored on a scheduled session so a later turn does not inherit
 * the Opus chat default.
 * @param {object|null|undefined} record
 */
function scheduledModelLock(record) {
  try {
    return choiceToLock(futureAgentChoice(record));
  } catch {
    // The chat still opens. Only a run needs the model.
    return "sonnet";
  }
}

/** A subagent of a scheduled run is at work, or its result has not been read. @param {string} sid */
function scheduledWorkLeft(sid) {
  return unsettledSubagents(sid).some((task) => task.kind === "future-agent");
}

/** @param {string} sid @param {Session} session */
async function endScheduledRun(sid, session) {
  const workspace = sessionWorkspace(session);
  session.scheduledWaits = false;
  await patchChatHistoryScheduledEnd({ email: session.email, sessionId: sid, workspace, root: session.historyRoot }).catch((err) => {
    console.error("[future-agents] end time", err instanceof Error ? err.message : err);
  });
  session.scheduledKickoff = false;
  notifyScheduledThread(session.email, workspace, sid, session.status || "idle");
}

/**
 * Start the scheduled run on the existing thread. Does not take UI focus.
 * Only the scheduler calls this. It decides whether the record may run.
 * @param {object} record
 * @param {() => Promise<object|null>} claim
 */
async function startScheduledTurn(record, claim) {
  const { sessionId: sid, email, workspace } = record;
  let session = sessions.get(sid);
  if (!session) {
    const loaded = await loadChatHistory({
      email,
      sessionId: sid,
      workspace,
    });
    if (!loaded) throw new Error("the chat file is missing");
    session = sessions.get(sid);
    if (!session) {
      const messages = (loaded.messages || []).map((m) => messageFromHistory(m));
      applySendEventTimes(messages, loadT3ChatSendEvents(loaded.cursorAgent || ""));
      const uploadRoot = chatUploadDir(email, workspace, sid);
      session = {
        agent: null,
        email,
        workspace,
        starter: loaded.starter || "",
        createdAt: Date.parse(loaded.started) || Date.now(),
        lastUsedAt: Date.now(),
        uploads: [],
        uploadDirRel: uploadRoot,
        messages,
        status: "idle",
        workingLabel: null,
        runPromise: null,
        turnQueue: [],
        replayUiTranscript: true,
        imessageOrigin: null,
        imessageDeliverFinal: false,
        teamsOrigin: null,
        teamsDeliverFinal: false,
        tiktokOrigin: null,
        tiktokDeliverFinal: false,
        instagramOrigin: null,
        instagramDeliverFinal: false,
        guestCaller: null,
        ephemeralPinned: workspace === "jype" ? true : !loaded.ephemeral,
        modelChoices: loaded.modelChoices,
      };
      sessions.set(sid, session);
    }
  }
  // An unknown model fails here, before anything shows.
  scheduledAgentModelSpec(record);
  const claimed = await claim();
  if (!claimed) return null;
  session.person = claimed.person || personFromEmail(email);
  attachScheduledToSession(session, claimed);
  session.replayUiTranscript = true;
  const built = await scheduledTurnPrompt(session, claimed, true);
  const model = modelSelection(built.model);
  /** @type {TurnOpts} */
  const turnOpts = {
    prompt: built.prompt,
    promptSender: built.promptSender,
    from: built.from,
    subagentLimits: built.subagentLimits,
    images: [],
    model,
    normalized: email,
    nowContext: built.nowContext,
    attachmentCount: 0,
    sessionAttachmentCount: 0,
    bubble: "",
    scheduledKickoff: true,
  };
  claimChannelDelivery(session, turnOpts);
  session.lastUsedAt = Date.now();
  session.workingLabel = WORKING_LABEL_DEFAULT;
  // Last, because only the end of the turn takes it off again.
  session.scheduledKickoff = true;
  notifyScheduledThread(email, workspace, sid, "running");
  kickoffTurn(sid, session, turnOpts);
  // Here for every way a run ends: a reply, an error, a stop, an interrupt.
  const done = Promise.resolve(session.runPromise).finally(async () => {
    session.scheduledWaits = scheduledWorkLeft(sid);
    if (!session.scheduledWaits) await endScheduledRun(sid, session);
  });
  return { done };
}

export function startFutureAgentScheduler() {
  futureAgents
    .startChecks()
    .catch((err) => {
      console.error("[future-agents] scheduler", err);
    });
}

function gitCapture(args) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: REPO_ROOT }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(String(stdout || ""));
    });
  });
}

async function gitDirtySet() {
  const out = await gitCapture(["status", "--porcelain"]);
  if (out == null) return null;
  const set = new Set();
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    set.add(line.slice(3).trim());
  }
  return set;
}

async function restoreGitDirty(before) {
  if (!before) return;
  const after = await gitDirtySet();
  if (!after) return;
  const added = [...after].filter((path) => path && !before.has(path));
  if (!added.length) return;
  await new Promise((resolve) => {
    execFile("git", ["checkout", "--", ...added], { cwd: REPO_ROOT }, () => resolve());
  });
}

async function hiddenAgentText(session, prompt) {
  const model = copyModelSpec(DEFAULT_MODEL_SPEC);
  if (!session.agent || typeof session.agent.send !== "function") {
    await ensureSessionAgent(session, model);
  }
  const chunks = [];
  // Same send shape as a normal turn, without the extra chat tools.
  // Tracked file edits from this turn are checked out. Tool bubbles are dropped.
  // Voice summary stays on the slow default. Do not pass the live voice spec.
  const run = await sendLocalAgentTurn({
    agent: session.agent,
    payload: prompt,
    sendOpts: { model, person: usagePerson(session) },
    agentId: session.cursorAgentId || session.agent?.agentId || "",
    cwd: REPO_ROOT,
  });
  session.activeRun = run;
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
  const result = await run.wait();
  session.activeRun = null;
  let content = result && typeof result.result === "string" ? result.result.trim() : "";
  if (!content) {
    for (let i = chunks.length - 1; i >= 0; i--) {
      const piece = String(chunks[i] || "").trim();
      if (piece) {
        content = piece;
        break;
      }
    }
  }
  return content;
}

/**
 * Hidden turn for the voice summary. Does not take website focus.
 * @param {string} sid
 * @param {string} email
 * @param {string} prompt
 */
export async function sendVoiceSummaryTurn(sid, email, prompt) {
  const normalized = canonicalizeEmail(email);
  let session = sessions.get(sid);
  if (!session) {
    session = {
      agent: null,
      email: normalized,
      workspace: "",
      messages: [],
      status: "idle",
      turnQueue: [],
      voiceMode: true,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      uploads: [],
      uploadDirRel: null,
    };
    sessions.set(sid, session);
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const beforeLen = session.messages.length;
  const beforeGit = await gitDirtySet();
  let text = "";
  try {
    text = await hiddenAgentText(session, String(prompt || ""));
  } catch (err) {
    console.error("[voice] summary turn", err);
    text = "";
  } finally {
    if (session.messages.length > beforeLen) session.messages.length = beforeLen;
    session.activeRun = null;
    await restoreGitDirty(beforeGit);
  }
  return { text };
}

/**
 * Keep the spoken transcript on the 10-minute list. Summary bubbles are
 * only a stand-in when the session has no transcript yet.
 * @param {string} sid
 * @param {string} email
 * @param {{ role: "user"|"assistant", text: string }[]} bubbles
 */
export async function commitVoiceSummary(sid, email, bubbles) {
  const normalized = canonicalizeEmail(email);
  const rows = (bubbles || []).map((b) => stampMessage(b.role, b.text));
  const session = sessions.get(sid);
  if (!session) {
    const first = rows.find((row) => row.role === "user");
    await persistChatHistory({
      email: normalized,
      sessionId: sid,
      messages: rows,
      ephemeral: true,
      voice: "router",
      title: withVoiceTitlePrefix(fallbackChatTitle(first?.content || ""), "router"),
    });
    return { ok: true, rebuilt: true };
  }
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const kept = (session.messages || []).filter(
    (row) => row && !row.wake && (row.role === "user" || row.role === "assistant")
  );
  for (const row of kept) delete row.scratch;
  session.messages = kept.length ? kept : rows;
  session.voiceHistory = session.voiceHistory || "router";
  session.voiceMode = false;
  session.replayUiTranscript = true;
  session.turnQueue = [];
  session.status = "idle";
  await persistSessionHistory(sid, session);
  return { ok: true, rebuilt: false };
}

/**
 * Stop a live voice turn without starting another send.
 * @param {string} sid
 * @param {string} email
 */
export async function cancelVoiceAgentTurn(sid, email) {
  const normalized = canonicalizeEmail(email);
  const session = sessions.get(String(sid || ""));
  if (!session) return { cancelled: false };
  if (!canAccessSession(session, normalized)) {
    const err = new Error("forbidden");
    err.status = 403;
    throw err;
  }
  const running = session.status === "running" || (session.turnQueue || []).length > 0;
  if (!running) return { cancelled: false };
  session.interrupting = true;
  try {
    await cancelActiveRun(session);
    session.turnQueue = [];
    session.status = "idle";
    releaseTurnRun(session);
    forgetDelegateWatch(String(sid || ""));
  } finally {
    session.interrupting = false;
  }
  return { cancelled: true };
}

function lastVoiceAssistant(session) {
  const rows = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]?.role !== "assistant") continue;
    const text = String(rows[i].content || "").trim();
    if (text) return text;
  }
  return "";
}

/**
 * What still needs a reply card after the thread finishes.
 * Lines already spoken with voice_card stay on the phone.
 * A new final sentence gets its own card.
 * @param {Session|null|undefined} thread
 */
export function pendingVoiceReply(thread) {
  const published = (Array.isArray(thread?.voicePublished) ? thread.voicePublished : [])
    .map((line) => speakableText(line))
    .filter(Boolean);
  const lastPub = published.length ? published[published.length - 1] : "";
  const assistant = speakableText(lastVoiceAssistant(thread));
  const card = speakableText(thread?.voiceSpoken || "");
  let spoken = "";
  if (assistant && assistant !== lastPub) spoken = assistant;
  else if (card && !published.includes(card)) spoken = card;
  if (!spoken) return { spoken: "", summary: "", published };
  const summary =
    spoken === card && String(thread?.voiceSummary || "").trim()
      ? voiceSummaryLine(thread.voiceSummary)
      : voiceSummaryLine(spoken);
  return { spoken, summary, published };
}

/**
 * True while this email's voice router, a voice thread, or a
 * subagent of a voice thread is still in a turn. The recording desk's
 * own busy flag does not stay up for that thread.
 * @param {string} email
 */
export function voiceAgentsBusy(email) {
  const normalized = canonicalizeEmail(email);
  if (!normalized) return false;
  /** @type {Set<string>} */
  const voice = new Set();
  for (const [sid, session] of sessions) {
    if (!session || canonicalizeEmail(session.email) !== normalized) continue;
    const kind = String(session.voiceHistory || "");
    if (kind === "router" || kind === "transcript" || kind === "thread") {
      voice.add(sid);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [sid, session] of sessions) {
      if (!session || voice.has(sid) || canonicalizeEmail(session.email) !== normalized) continue;
      const router = String(session.routerSessionId || session.parentSessionId || "");
      if (router && voice.has(router)) {
        voice.add(sid);
        grew = true;
      }
    }
  }
  for (const sid of voice) {
    const session = sessions.get(sid);
    if (!session) continue;
    if (sessionHasBackgroundWork(session) || session.runPromise) return true;
  }
  return false;
}

/**
 * Card to return from a voice route. A thread that is still going does
 * not hold the next recording. That card is spoken when the turn ends.
 * @param {Session|null|undefined} thread
 */
export function voiceRouteResult(thread) {
  if (
    thread &&
    (thread.status === "running" ||
      thread.runPromise ||
      (Array.isArray(thread.turnQueue) && thread.turnQueue.length > 0))
  ) {
    return { spoken: "", summary: "", published: [] };
  }
  return pendingVoiceReply(thread);
}

/**
 * Reserve the final spoken line before the session goes idle, so a
 * second route does not speak it again.
 * @param {Session|null|undefined} session
 */
function claimVoiceThreadReply(session) {
  if (String(session?.voiceHistory || "") !== "thread") return null;
  if (session.interrupting) return null;
  const pending = pendingVoiceReply(session);
  if (!pending.spoken) return null;
  if (!Array.isArray(session.voicePublished)) session.voicePublished = [];
  session.voicePublished.push(pending.spoken);
  session.voiceSpoken = pending.spoken;
  session.voiceSummary = pending.summary;
  return pending;
}

/**
 * @param {Session} session
 * @param {{ spoken: string, summary: string }} pending
 */
async function publishClaimedVoiceReply(session, pending) {
  try {
    const result = await publishVoiceReply(session.email, pending.spoken, pending.summary);
    if (result?.error) console.error("[voice] final card", result.error);
  } catch (err) {
    console.error("[voice] final card", err);
  }
}

/**
 * Hand a transcript to the voice router and wait until it routes.
 * Does not wait for the thread, and does not take the website's open chat.
 * The next recording can message that thread, or start another one, while
 * the first thread is still going. Same handoff as Teams and iMessage.
 * @param {string} email
 * @param {{
 *   transcript?: string,
 *   audioPath?: string,
 *   routerId?: string,
 *   choice?: import("./chat-models.js").ModelChoice|null,
 *   root?: string,
 * }} info routerId: the router of the picked model, or empty to start one.
 *   choice: the pick in the Voice tab. root: chat files of a test.
 */
export async function speakVoiceTranscript(email, info = {}) {
  const normalized = canonicalizeEmail(email);
  const transcript = String(info.transcript || "").trim();
  const audioPath = String(info.audioPath || "").trim();
  if (!transcript) return { spoken: "", summary: "", routerId: "" };
  let sid = String(info.routerId || "").trim();
  let session = sid ? sessions.get(sid) : null;
  if (!session && sid) {
    session = await hydrateAgentSession(sid, normalized, { workspace: "", root: info.root });
  }
  const choice = info.choice || null;
  const spec = choice ? specForChoice(choice) : copyModelSpec(VOICE_LIVE_MODEL_SPEC);
  if (!session || session.email !== normalized) {
    const started = await startAgent(normalized, {
      skipFocus: true,
      voiceDesk: true,
      model: spec,
    });
    sid = started.sessionId;
    session = sessions.get(sid);
  }
  if (!session) {
    const err = new Error("voice router missing");
    err.status = 500;
    throw err;
  }
  session.role = "router";
  session.voiceHistory = "router";
  session.voiceMode = false;
  session.voiceModelSpec = spec;
  if (info.root) session.historyRoot = info.root;
  session.ephemeralPinned = false;
  session.teamsDeliverFinal = false;
  session.imessageDeliverFinal = false;
  session.tiktokDeliverFinal = false;
  session.instagramDeliverFinal = false;
  const line = voiceRecordingLine(audioPath);
  const forward = line ? `${transcript}\n\n${line}` : transcript;
  const before = new Set(Array.isArray(session.threadSessionIds) ? session.threadSessionIds : []);
  await messageAgent(
    sid,
    normalized,
    transcript,
    [],
    { client: "voice", view: "voice" },
    session.status === "running",
    { mentionForwardText: forward, sender: normalized, voiceChoice: choice }
  );
  if (session.runPromise) await session.runPromise.catch(() => {});
  let thread = null;
  for (const id of session.threadSessionIds || []) {
    if (!before.has(id)) thread = sessions.get(id) || thread;
  }
  if (!thread) {
    let best = 0;
    for (const id of session.threadSessionIds || []) {
      const row = sessions.get(id);
      const at = Number(row?.lastUsedAt) || 0;
      if (row && at >= best) {
        best = at;
        thread = row;
      }
    }
  }
  const pending = voiceRouteResult(thread);
  return {
    spoken: pending.spoken,
    summary: pending.summary,
    published: pending.published,
    routerId: sid,
  };
}

/** @param {string} id @param {Session} session */
export function installAgentSessionForTests(id, session) {
  sessions.set(id, session);
}

export const startScheduledTurnForTests = startScheduledTurn;

/** @param {string} id */
export function discardAgentSessionForTests(id) {
  const session = sessions.get(id);
  sessions.delete(id);
  if (session?.email && activeByEmail.get(focusKey(session.email, session.workspace)) === id) {
    activeByEmail.delete(focusKey(session.email, session.workspace));
  }
}

/** True while the 10 minute list refresh is waiting on this chat. */
export function ephemeralHideArmedForTests(sid) {
  return ephemeralHideTimers.has(String(sid || ""));
}

/**
 * Start a turn on a session installed for tests. The promise is the turn.
 * @param {string} sid
 * @param {object} opts
 */
export function beginAgentTurnForTests(sid, opts) {
  const session = sessions.get(sid);
  if (!session) throw new Error("session missing");
  kickoffTurn(sid, session, opts);
  return session.runPromise;
}

/** @param {string} sid */
export function persistSessionHistoryForTests(sid, opts = {}) {
  const session = sessions.get(sid);
  if (!session) throw new Error("session missing");
  if (opts.root) session.historyRoot = opts.root;
  return persistSessionHistory(sid, session);
}

setVoiceThreadsProbe(voiceAgentsBusy);

setT3DelegateHoldHook((threadId) => {
  const id = String(threadId || "");
  if (!id) return;
  for (const [sid, session] of sessions) {
    if (
      String(session?.cursorAgentId || "") === id ||
      String(session?.agent?.agentId || "") === id
    ) {
      rememberDelegateWatch({ sessionId: sid, email: session.email || "" });
      // It may wait for the person now, or no longer.
      notifyAgentClients(session, session.email, { source: "agent", sessionId: sid, status: shownStatus(session) });
    }
  }
});

export { lostMentionCharges };

/** Charges a dead worker left, but for the ones recoverOpenTurns takes care of. */
export function lostAppTurns() {
  const open = listOpenTurns().map((row) => row.chargeId || "");
  return lostChargedTurns(undefined, new Set(open));
}

export {
  postVoiceRecording,
  voiceState,
  voiceAudio,
  voicePlayed,
  voiceDismiss,
} from "./voice-agent.js";
