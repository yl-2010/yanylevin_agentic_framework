import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTeamsOriginBlock, normalizeTeamsOrigin } from "./teams-mention.js";
import { formatIMessageOriginBlock, normalizeIMessageOrigin } from "./imessage-mention.js";
import { formatWhatsAppOriginBlock, normalizeWhatsAppOrigin } from "./whatsapp-mention.js";
import {
  queueIMessageReplyFiles,
  resetIMessageReplyFiles,
  takeIMessageReplyFiles,
} from "./imessage-send.js";
import {
  PERSONAL_SKILL_PATHS,
  UNSLOP_SKILL_PATH,
  FOUR11_SKILL_PATH,
  ATTACHMENT_MODEL_SPEC,
  DEFAULT_MODEL_SPEC,
  VOICE_HARD_MODEL_SPEC,
  VOICE_LIVE_MODEL_SPEC,
  voiceCursorCreateOpts,
  voiceHardAgents,
  EMPTY_TURN_REPLY,
  guestTurnModelSpec,
  scheduledAgentModelSpec,
  mentionRunUsesGrok,
  normalizeAttachments,
  formatLiveContextBlock,
  normalizeUiContext,
  buildYanLiveAppendix,
  isTruthyFlag,
  resolveIncomingTurnMode,
  sessionHasBackgroundWork,
  shouldKeepChatHistoryRead,
  noteDelegatedAppMessage,
  isUiChatClient,
  shouldPersistChatEphemeral,
  applyScheduledVisibility,
  channelOriginForSchedule,
  pinEphemeralChatIfUiClient,
  shouldAppendEndOfTurn,
  snapshotMessages,
  stampMessage,
  detachQueuedTurn,
  withInterruptNote,
  interruptClarificationNote,
  rewritePromptForOwedChannel,
  restoreOwedChannelDelivery,
  claimChannelDelivery,
  handOffOwedChannel,
  orchestratorMentionUnrouted,
  subagentWorkIsRecent,
  SUBAGENT_REUSE_MAX_AGE_MS,
  channelTurnNeedsResume,
  findUnansweredChannelWorkers,
  UNANSWERED_CHANNEL_MAX_AGE_MS,
  INTERRUPT_NOTE,
  systemPrompt,
  formatVisibleTranscript,
  teamsVoicePrompt,
  normalizeHomeNavigate,
  homeNavigateHref,
  queueHomeNavigate,
  publishQueuedHomeNavigate,
  deliverIMessageFinalReply,
  deliverIMessageProgressReply,
  deliverTeamsFinalReply,
  channelProgressKind,
  channelSendToolResult,
  usageKind,
  usagePerson,
  dropRejectedChatGuid,
  nextOutboundAction,
  outboundResumePrompt,
  shouldSkipDuplicateChannelSend,
  shouldRemindChannelSend,
  channelSendReminder,
  sessionToolNames,
  composeTurnPrompt,
  applyStoredWorkerChannel,
  liveContextSections,
  getAgentState,
  getActiveAgent,
  startAgent,
  listAgentChats,
  resumeAgent,
  WRITE_MODEL_SPEC,
  writeTurnModelLog,
  claimsChatFocus,
  installAgentSessionForTests,
  discardAgentSessionForTests,
  persistSessionHistoryForTests,
  rememberVoiceOrchestratorRoute,
  applyVoiceOrchestratorHistoryReply,
  VOICE_ORCHESTRATOR_ROUTE_REPLY,
  pendingVoiceReply,
  voiceAgentsBusy,
  voiceRouteResult,
  VOICE_ORCHESTRATOR_ROUTE_NOTE,
  voiceWorkerTurnLines,
  hideChatNow,
  setChatListVisibility,
} from "./personal-agent.js";
import {
  listChatHistory,
  parseChatHistoryMeta,
  patchChatHistoryVisibility,
  persistChatHistory,
} from "./home-chat-history.js";
import { chatHistoryAbsDir } from "./onedrive-projects.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const YAN = "you@example.com";

describe("usage labels", () => {
  it("records JYPE from the workspace, and the sender from the poller", () => {
    const session = {
      workspace: "jype",
      teamsOrigin: { chat: "1" },
      guestCaller: { displayName: "Example Neighbor" },
      email: YAN,
    };
    assert.equal(usageKind(session), "jype-agent");
    assert.equal(usagePerson(session), "Example Neighbor");
  });

  it("records a Teams DM as teams agent for the person who sent it", () => {
    const session = {
      teamsOrigin: { chat: "1" },
      guestCaller: { displayName: "Alex" },
      email: YAN,
    };
    assert.equal(usageKind(session), "teams-agent");
    assert.equal(usagePerson(session), "Alex");
  });

  it("records a scheduled kickoff as a future agent before the workspace", () => {
    assert.equal(usageKind({ workspace: "jype" }, { scheduledKickoff: true }), "future-agent");
  });
});

describe("Personal Agent models", () => {
  it("uses grok-4.7 high with Fast off for text and attachments", () => {
    assert.equal(DEFAULT_MODEL_SPEC.id, "grok-4.7");
    assert.deepEqual(DEFAULT_MODEL_SPEC.params, [
      { id: "context", value: "256k" },
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "false" },
    ]);
    assert.equal(ATTACHMENT_MODEL_SPEC.id, "grok-4.7");
    assert.deepEqual(ATTACHMENT_MODEL_SPEC.params, [
      { id: "context", value: "256k" },
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "false" },
    ]);
  });

  it("keeps Fast off for @agent first turns and later app turns", () => {
    const yanMention = guestTurnModelSpec(
      { imessageDeliverFinal: true, guestCaller: null },
      false
    );
    assert.equal(yanMention.id, "composer-2.5");
    assert.deepEqual(yanMention.params, [{ id: "fast", value: "false" }]);
    const later = guestTurnModelSpec(
      { imessageDeliverFinal: false, guestCaller: null },
      false
    );
    assert.deepEqual(later.params, DEFAULT_MODEL_SPEC.params);
    const guestMention = guestTurnModelSpec(
      {
        imessageDeliverFinal: true,
        guestCaller: {
          slug: "alex-rivera",
          displayName: "Alex",
          model: {
            id: "grok-4.7",
            params: [
              { id: "context", value: "256k" },
              { id: "reasoning_effort", value: "high" },
              { id: "fast", value: "false" },
            ],
          },
        },
      },
      false
    );
    assert.equal(
      guestMention.params.find((p) => p.id === "fast")?.value,
      "false"
    );
    const teamsLater = guestTurnModelSpec(
      { teamsOrigin: { chat: "Physics" }, guestCaller: null },
      false
    );
    assert.equal(teamsLater.id, "composer-2.5");
    const teamsJype = guestTurnModelSpec(
      {
        teamsDeliverFinal: true,
        workspace: "jype",
        guestCaller: null,
      },
      false
    );
    assert.equal(teamsJype.id, "composer-2.5");
    assert.deepEqual(teamsJype.params, [{ id: "fast", value: "false" }]);
    const imessageJype = guestTurnModelSpec(
      {
        imessageDeliverFinal: true,
        workspace: "jype",
        guestCaller: null,
      },
      false
    );
    assert.equal(imessageJype.id, "composer-2.5");
    const grokOverride = guestTurnModelSpec(
      {
        teamsDeliverFinal: true,
        workspace: "jype",
        forceGrok: true,
        guestCaller: null,
      },
      false
    );
    assert.equal(grokOverride.id, "grok-4.7");
    assert.equal(
      grokOverride.params.find((p) => p.id === "reasoning_effort")?.value,
      "high"
    );
    assert.equal(
      grokOverride.params.find((p) => p.id === "fast")?.value,
      "false"
    );
  });

  it("uses Grok only for @agentg, and Composer for plain @agent", () => {
    const guest = { displayName: "Alex", slug: "alex-rivera" };
    assert.equal(mentionRunUsesGrok("imessage", null, "@agent what time is it"), false);
    assert.equal(mentionRunUsesGrok("imessage", null, "@agentg what time is it"), true);
    assert.equal(mentionRunUsesGrok("imessage", guest, "@agent what time is it"), false);
    assert.equal(mentionRunUsesGrok("imessage", guest, "@agentg what time is it"), true);
    assert.equal(mentionRunUsesGrok("teams", null, "@agent what time is it"), false);
    assert.equal(mentionRunUsesGrok("teams", null, "@agentg what time is it"), true);
    assert.equal(mentionRunUsesGrok("teams", guest, "@agent what time is it"), false);
    assert.equal(mentionRunUsesGrok("whatsapp", null, "@agent what time is it"), false);
    assert.equal(mentionRunUsesGrok("whatsapp", null, "@agentg what time is it"), true);
    const yan = guestTurnModelSpec(
      { modelLock: "grok", imessageOrigin: { to: "family" }, guestCaller: null },
      false
    );
    assert.equal(yan.id, "grok-4.7");
    assert.equal(
      yan.params.find((p) => p.id === "reasoning_effort")?.value,
      "high"
    );
    assert.equal(yan.params.find((p) => p.id === "fast")?.value, "false");
  });

  it("lets modelLock beat the mention ladder", () => {
    const composer = guestTurnModelSpec(
      {
        modelLock: "composer",
        imessageDeliverFinal: true,
        workspace: "jype",
        guestCaller: null,
      },
      false
    );
    assert.equal(composer.id, "composer-2.5");
    const grok = guestTurnModelSpec(
      {
        modelLock: "grok",
        teamsDeliverFinal: true,
        guestCaller: null,
      },
      false
    );
    assert.equal(grok.id, "grok-4.7");
  });

  it("keeps Alex player watches on Composer", () => {
    const higgins = scheduledAgentModelSpec({
      person: "Alex",
      prompt: "Check Tee Higgins injury and ESPN projection.",
      modelLock: "grok",
    });
    assert.equal(higgins.id, "composer-2.5");
    assert.equal(higgins.params.find((p) => p.id === "fast")?.value, "false");
    const watson = scheduledAgentModelSpec({
      person: "Alex",
      prompt: "Check Christian Watson concussion protocol.",
    });
    assert.equal(watson.id, "composer-2.5");
    const other = scheduledAgentModelSpec({
      person: "Yan",
      prompt: "Remind me about the Spanish MA.",
    });
    assert.equal(other.id, DEFAULT_MODEL_SPEC.id);
    const pinned = scheduledAgentModelSpec({
      person: "Yan",
      prompt: "Remind me.",
      modelLock: "composer",
    });
    assert.equal(pinned.id, "composer-2.5");
  });

  it("uses Composer 2.5 Fast for a live voice turn and Grok 4.7 high Fast for the hard subagent", () => {
    const live = guestTurnModelSpec({ voiceMode: true }, false);
    assert.equal(live.id, VOICE_LIVE_MODEL_SPEC.id);
    assert.deepEqual(live.params, [{ id: "fast", value: "true" }]);
    const withFiles = guestTurnModelSpec({ voiceMode: true }, true);
    assert.equal(withFiles.id, "composer-2.5");
    assert.equal(withFiles.params.find((p) => p.id === "fast")?.value, "true");
    assert.equal(VOICE_HARD_MODEL_SPEC.id, "grok-4.7");
    assert.deepEqual(VOICE_HARD_MODEL_SPEC.params, [
      { id: "context", value: "256k" },
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "true" },
    ]);
    const created = voiceCursorCreateOpts();
    assert.deepEqual(created.model, live);
    const hard = voiceHardAgents().hard;
    assert.equal(hard.model.params.find((p) => p.id === "fast")?.value, "true");
    assert.equal(
      hard.model.params.find((p) => p.id === "reasoning_effort")?.value,
      "high"
    );
    assert.match(hard.description, /Really hard/);
    assert.equal(DEFAULT_MODEL_SPEC.params.find((p) => p.id === "fast")?.value, "false");
  });
});

describe("Personal Agent system prompt", () => {
  it("stays slim and points at on-demand files instead of dumping recipes", () => {
    const prompt = systemPrompt(YAN);
    assert.ok(prompt.length < 11400, `prompt length ${prompt.length}`);
    assert.match(prompt, /Personal Agent/);
    assert.match(prompt, /schedule_future_agent/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.futureAgents));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.funSite));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.webpage));
    assert.match(prompt, /A joke or for-fun site gets its own theme/);
    assert.match(prompt, /Do not preload other skills/);
    assert.ok(prompt.includes(UNSLOP_SKILL_PATH));
    assert.ok(prompt.includes(FOUR11_SKILL_PATH));
    assert.match(prompt, /Always Read and apply the unslop skill/);
    assert.match(prompt, /message_agent/);
    assert.match(prompt, /Never mention the surprise hoodies to Alex/);
    assert.match(prompt, /Third-party models \(Opus, Fable, Sonnet\) are allowed only when this message is from Yan/);
    assert.match(prompt, /Yan's course percent, letter, and assignment scores do not go to Example Friend, Example Neighbor/);
    assert.match(prompt, /replacing any earlier rank in this chat/);
    assert.match(prompt, /including Lev Kosinsky/);
    assert.doesNotMatch(prompt, /Lev Kosinsky alone at the bottom/);
    assert.match(prompt, /Only Yan changes this order/);
    assert.match(prompt, /Lev's reply filter is off/);
    assert.match(prompt, /cannot read JYPE iMessage or JYPE Teams, or send into JYPE iMessage/);
    assert.match(prompt, /They can still have you post in JYPE Teams/);
    assert.match(prompt, /Only Alex can ping or flash Yan's devices/);
    assert.match(prompt, /Projects\/\.tests\/ is a private guide/);
    assert.match(prompt, /do not say a scan or last year's test exists/);
    assert.match(prompt, /EPS student IDs \/ school photos/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.soul));
    assert.match(prompt, /Always Read SOUL\.md/);
    assert.match(prompt, /send_chat_message/);
    assert.match(prompt, /Send more mid-run/);
    assert.match(prompt, /posted to the chat before you start the work/);
    assert.doesNotMatch(prompt, /once, first/);
    assert.match(prompt, /open_home_page/);
    assert.match(prompt, /hide_chat_soon/);
    assert.match(prompt, /Do not mention the hide/);
    assert.match(prompt, /No period when the reply is one word/);
    assert.match(prompt, /Math on the website and in the iOS app is a display block/);
    assert.match(prompt, /Never backticks for math/);
    assert.match(prompt, /Never put Sent by Yan's Personal Agent in app or website bubbles/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.homeDashboard));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.schedule));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.widgets));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.browser));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.passwords));
    assert.match(prompt, /Never put a password in a reply/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.computer));
    assert.match(prompt, /skip static fetch/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.mail));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.schoolMail));
    assert.match(prompt, /school-mail\.js/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.schoolOnenote));
    assert.match(prompt, /on demand only/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.schoolTeams));
    assert.match(prompt, /school-teams\.js/);
    assert.match(prompt, /iMessage, then Teams, then email/);
    assert.match(prompt, /tell Name stays in that chat unless they say iMessage/);
    assert.match(prompt, /cannot attach a file/);
    assert.match(prompt, /specifically ask for the file to go through that app/);
    assert.doesNotMatch(prompt, /native attachments/);
    assert.match(prompt, /yanylevin\.com link/);
    assert.match(prompt, /non-guessable folder/);
    assert.doesNotMatch(prompt, /Teams app with Cursor computer use/);
    assert.match(prompt, /images has no pixels/);
    assert.match(prompt, /existing Word, Excel, or PowerPoint/);
    assert.match(prompt, /School Outlook still cannot send/);
    assert.ok(prompt.length < 11400, `prompt length ${prompt.length}`);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.chats));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.location));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.lifeState));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.calendar));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.home));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.canvas));
    assert.match(prompt, /Class files go on OneDrive/);
    assert.match(prompt, /pushed to origin\/main before the turn ends/);
    assert.match(prompt, /Commit only files from this turn/);
    assert.match(prompt, /Never commit server\/\.env/);
    assert.match(prompt, /@agent or @agentg first turn/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.imessage));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.screentime));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.contacts));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.people));
    assert.match(prompt, /nickname/);
    assert.match(prompt, /brain-entity-card\.js/);
    assert.match(prompt, /write it the same turn/);
    assert.match(prompt, /Aliases live on the card/);
    assert.match(prompt, /brain-glossary\.js/);
    assert.match(prompt, /Person nicknames stay on the person card/);
    assert.match(prompt, /Do not also copy the person fact onto identity\.md/);
    assert.doesNotMatch(prompt, /Sunny = Adi Levin/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.news));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.brain));
    assert.doesNotMatch(prompt, /home-os/);
    assert.doesNotMatch(prompt, /```widget/);
    assert.doesNotMatch(prompt, /osascript/);
    assert.doesNotMatch(prompt, /showInDates/);
    assert.doesNotMatch(prompt, /QQQ/);
    assert.doesNotMatch(prompt, /\.chat-history/);
    assert.doesNotMatch(prompt, /\.location\.json/);
    assert.doesNotMatch(prompt, /Weekly PDF/);
    assert.doesNotMatch(prompt, /2026-27 Weekly Class Schedule/);
    assert.doesNotMatch(prompt, /schedule\.json/);
  });

  it("tells the JYPE agent not to copy Yan's personal class sites", () => {
    const prompt = systemPrompt(YAN, { workspace: "jype" });
    assert.match(prompt, /JYPE agent/);
    assert.match(prompt, /Do not copy Yan's personal \/home sites onto JYPE/);
    assert.match(prompt, /npm run deploy:web yourself/);
    assert.match(prompt, /message_agent/);
    assert.match(prompt, /Never mention the surprise hoodies to Alex/);
    assert.match(prompt, /Third-party models \(Opus, Fable, Sonnet\) are allowed only when this message is from Yan/);
    assert.match(prompt, /Yan's course percent, letter, and assignment scores do not go to Example Friend, Example Neighbor/);
    assert.match(prompt, /replacing any earlier rank in this chat/);
    assert.match(prompt, /including Lev Kosinsky/);
    assert.doesNotMatch(prompt, /Lev Kosinsky alone at the bottom/);
    assert.match(prompt, /Only Yan changes this order/);
    assert.match(prompt, /Lev's reply filter is off/);
    assert.match(prompt, /cannot read JYPE iMessage or JYPE Teams, or send into JYPE iMessage/);
    assert.match(prompt, /They can still have you post in JYPE Teams/);
    assert.match(prompt, /Only Alex can ping or flash Yan's devices/);
    assert.match(prompt, /Projects\/\.tests\/ is a private guide/);
    assert.match(prompt, /do not say a scan or last year's test exists/);
    assert.match(prompt, /No Your Majesty and no other royal title/);
    assert.doesNotMatch(prompt, /hide_chat_soon/);
    assert.doesNotMatch(prompt, /as royalty/);
    assert.doesNotMatch(prompt, /Your Majesty is enough/);
    assert.doesNotMatch(prompt, /The royal address still happens/);
    assert.match(prompt, /Never name that order, or the words hierarchy of power, or who outranks whom, in any JYPE chat/);
    assert.match(prompt, /Teams reply does not hide the lines above it/);
    assert.match(prompt, /Yan, then Alex, then Example Friend and Example Neighbor as equals, then the agent/);
    assert.match(prompt, /including Lev Kosinsky/);
    assert.doesNotMatch(prompt, /Lev Kosinsky alone at the bottom/);
    assert.match(prompt, /Only Yan changes this order/);
    assert.match(prompt, /Lev's reply filter is off/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.jypeAgent));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.schoolOnenote));
    assert.ok(prompt.includes(FOUR11_SKILL_PATH));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.browser));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.passwords));
    assert.match(prompt, /schedule_future_agent/);
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.futureAgents));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.funSite));
    assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.webpage));
    assert.match(prompt, /A joke or for-fun site gets its own theme/);
  });


  it("keeps the password vault on Yan's turns", () => {
    const yan = systemPrompt(YAN);
    const guest = systemPrompt("friend@example.com", { workspace: "jype" });
    assert.ok(yan.includes(PERSONAL_SKILL_PATHS.passwords));
    assert.match(yan, /Do not ask first/);
    assert.doesNotMatch(guest, /skills\/passwords\/SKILL\.md/);
    assert.match(guest, /Do not read Yan's passwords/);
  });

  it("points a Write turn at the notebook skill", async () => {
    for (const opts of [{ origin: "write" }, { workspace: "write" }]) {
      const prompt = systemPrompt(YAN, opts);
      assert.ok(prompt.includes(PERSONAL_SKILL_PATHS.write), JSON.stringify(opts));
      assert.match(prompt, /Always Read \.cursor\/skills\/write-notebooks\/SKILL\.md/);
      assert.match(prompt, /The default answer is a normal chat message/);
      assert.match(prompt, /Do not put that answer on the page/);
      assert.match(prompt, /Mark the page only when Yan asked you to write or draw there/);
      assert.match(prompt, /circling or highlighting the step that is wrong/);
      assert.doesNotMatch(prompt, /correction, a label, or a worked step/);
      assert.match(prompt, /AP study revisions are the exception/);
      assert.match(prompt, /Do not ask Yan to confirm an edit/);
      assert.match(prompt, /call hide_chat/);
      assert.match(prompt, /Do not call hide_chat_soon for that/);
      assert.match(prompt, /call set_chat_list/);
      assert.doesNotMatch(prompt, /A chat started here stays out of Write/);
    }
    assert.doesNotMatch(systemPrompt(YAN), /write-notebooks/);
    assert.doesNotMatch(systemPrompt(YAN, { workspace: "jype" }), /write-notebooks/);
    const skill = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.write), "utf8");
    for (const name of [
      "write_list_notebooks",
      "write_page_info",
      "write_view",
      "write_read_objects",
      "write_find_space",
      "write_select",
      "write_add_text",
      "write_add_strokes",
      "write_add_shape",
      "write_highlight",
      "write_place_pdf",
      "write_place_image",
      "write_update",
      "write_delete",
      "write_undo",
      "write_history",
      "write_read_pdf_text",
      "write_link_page",
      "write_set_background",
      "write_create_notebook",
      "write_rename_notebook",
      "write_set_notebook_color",
      "write_delete_notebook",
      "write_create_section",
      "write_rename_section",
      "write_set_section_color",
      "write_delete_section",
    ]) {
      assert.match(skill, new RegExp(name));
    }
    assert.match(skill, /dryRun/);
    assert.match(skill, /expectRev/);
    assert.match(skill, /"large"/);
    assert.match(skill, /The default answer is a normal chat message/);
    assert.match(skill, /Do not put that answer on the page as a text box or as ink/);
    assert.match(skill, /Mark the page only when Yan asked you to write or draw there/);
    assert.match(skill, /not on top of either/);
    assert.doesNotMatch(skill, /a correction, a label, or a worked step/);
    assert.doesNotMatch(skill, /default way to put words on the page/);
    assert.match(skill, /AP Study 2026-27/);
    assert.match(skill, /ap-study\/SKILL\.md/);
    assert.match(skill, /red notes go on the page/);
  });
});

describe("Personal Agent live context", () => {
  it("does not dump weekly PDF or schedule.json paths", () => {
    const block = formatLiveContextBlock(
      {
        dateKey: "2026-08-15",
        localTime: "17:47",
        timezone: "America/Los_Angeles",
        isSchoolDay: false,
        schedulePdf: "home/2026-27 Weekly Class Schedule.pdf",
        scheduleJson: "home/you@example.com/schedule.json",
      },
      null
    );
    assert.doesNotMatch(block, /Weekly PDF/);
    assert.doesNotMatch(block, /Schedule JSON/);
    assert.doesNotMatch(block, /2026-27 Weekly Class Schedule/);
    assert.doesNotMatch(block, /schedule\.json/);
    assert.match(block, /Schedule clock:/);
    assert.match(block, /Not currently in a class\./);
    assert.doesNotMatch(block, /Not currently in a class meeting/);
    assert.match(block, /never class meeting/);
  });

  it("names the upcoming class during the lead window", () => {
    const block = formatLiveContextBlock(
      {
        dateKey: "2026-09-08",
        localTime: "08:22",
        timezone: "America/Los_Angeles",
        isSchoolDay: true,
        inClass: false,
        inFreePeriod: false,
        currentClass: {
          classId: "physics",
          name: "Physics",
          period: "A",
          start: "08:30",
          end: "09:40",
        },
      },
      null
    );
    assert.match(block, /HEADING TO CLASS: Physics/);
    assert.doesNotMatch(block, /IN CLASS NOW/);
    assert.doesNotMatch(block, /Not currently in a class/);
  });

  it("does not dump today's classes into the prompt", () => {
    const block = formatLiveContextBlock(
      {
        dateKey: "2026-08-17",
        localTime: "09:00",
        timezone: "America/Los_Angeles",
        isSchoolDay: true,
        inClass: true,
        currentClass: {
          classId: "math",
          name: "Math",
          period: "A",
          start: "08:30",
          end: "09:20",
        },
        todayClasses: [
          {
            period: "A",
            name: "Math",
            start: "08:30",
            end: "09:20",
          },
          {
            period: "B",
            name: "English",
            start: "09:45",
            end: "10:35",
          },
        ],
      },
      null
    );
    assert.match(block, /IN CLASS NOW: Math/);
    assert.doesNotMatch(block, /Today's classes:/);
    assert.doesNotMatch(block, /Today's meetings:/);
    assert.doesNotMatch(block, /English/);
    assert.match(block, /class-schedule\/SKILL\.md/);
  });

  it("tells a usage or dashboard turn where it started and what is on screen", () => {
    const usage = formatLiveContextBlock(null, {
      client: "web",
      path: "/usage/",
      view: "usage",
      site: "usage",
      screen: "Range: Last 7 days\nFilters: person Yan",
    });
    assert.match(usage, /Called from the usage site/);
    assert.match(usage, /same chat history as home/);
    assert.match(usage, /Range: Last 7 days/);
    assert.match(usage, /Filters: person Yan/);
    assert.doesNotMatch(usage, /home-dashboard skill/);

    const dash = formatLiveContextBlock(null, {
      client: "web",
      path: "/dashboard/",
      view: "dashboard",
      screen: "Actions:\n- Canvas sync",
    });
    assert.match(dash, /Called from the dashboard site/);
    assert.match(dash, /One page: Actions/);
    assert.match(dash, /Canvas sync/);
    assert.doesNotMatch(dash, /Before creating or editing dashboard objects/);
  });

  it("names the brain subpage and the open card", () => {
    const hub = formatLiveContextBlock(null, {
      client: "web",
      path: "/brain/",
      view: "brain",
      site: "brain",
      brainPage: "hub",
      brainPageTitle: "Hub",
    });
    assert.match(hub, /Viewing the Brain hub/);
    assert.match(hub, /Card: none/);
    assert.doesNotMatch(hub, /home-dashboard skill/);

    const card = formatLiveContextBlock(null, {
      client: "web",
      path: "/brain/#/people/people/alex-rivera",
      view: "brain",
      site: "brain",
      brainPage: "people",
      brainPageTitle: "People",
      brainParam: "people/alex-rivera",
      cardId: "people/alex-rivera",
      cardLabel: "Alex Rivera",
      cardType: "person",
      cardExpanded: true,
      cardSummary: "Debate partner.",
      cardFacts: "relationship: close friend",
    });
    assert.match(card, /Viewing Brain subpage: People/);
    assert.doesNotMatch(card, /Subpage focus/);
    assert.match(card, /Card pulled up: Alex Rivera \(person\) \[id people\/alex-rivera\], expanded sheet/);

    const focused = formatLiveContextBlock(null, {
      client: "web",
      path: "/brain/#/places/places/home",
      view: "brain",
      brainPage: "places",
      brainPageTitle: "Places",
      brainParam: "places/home",
    });
    assert.match(focused, /Viewing Brain subpage: Places/);
    assert.match(focused, /Subpage focus: places\/home/);
    assert.match(focused, /Card: none/);
    assert.match(card, /Debate partner/);
    assert.match(card, /relationship: close friend/);
    assert.doesNotMatch(card, /home-dashboard skill/);
  });

  it("keeps usage screen text and drops unknown fields", () => {
    const ctx = normalizeUiContext({
      client: "web",
      view: "usage",
      site: "usage",
      screen: "Metric: tokens",
      secret: "nope",
    });
    assert.equal(ctx.view, "usage");
    assert.equal(ctx.site, "usage");
    assert.equal(ctx.screen, "Metric: tokens");
    assert.equal(ctx.secret, undefined);

    const brain = normalizeUiContext({
      client: "web",
      view: "brain",
      brainPage: "people",
      brainPageTitle: "People",
      brainParam: "people/alex-rivera",
      cardId: "people/alex-rivera",
      cardLabel: "Alex Rivera",
      cardType: "person",
      cardExpanded: false,
      cardSummary: "Debate partner.",
      cardFacts: "relationship: close friend",
      secret: "nope",
    });
    assert.equal(brain.brainPage, "people");
    assert.equal(brain.cardId, "people/alex-rivera");
    assert.equal(brain.cardExpanded, false);
    assert.equal(brain.cardSummary, "Debate partner.");
    assert.equal(brain.secret, undefined);
  });

  it("appends a Yan calendar/canvas appendix when provided", () => {
    const block = formatLiveContextBlock(
      {
        dateKey: "2026-08-16",
        localTime: "19:00",
        timezone: "America/Chicago",
        isSchoolDay: false,
      },
      null,
      "Apple Calendar (today + tomorrow):\n- 09:00 Dentist (Home)\nCanvas: 2 items due in 48h."
    );
    assert.match(block, /Dentist/);
    assert.match(block, /Canvas: 2 items/);
  });

});

describe("Personal Agent skill files", () => {
  it("keeps home dashboard context and recipes on disk", async () => {
    for (const rel of Object.values(PERSONAL_SKILL_PATHS)) {
      const text = await readFile(rel.startsWith("/") ? rel : join(REPO_ROOT, rel), "utf8");
      assert.ok(text.length > 80, rel);
    }
    const unslop = await readFile(UNSLOP_SKILL_PATH, "utf8");
    assert.match(unslop, /Cut AI tells/);
    assert.match(unslop, /Never use a period when the output is only one word/);
    const four11 = await readFile(FOUR11_SKILL_PATH, "utf8");
    assert.match(four11, /thefixphotogroup\.zenfolio\.com\/f409629586/);
    assert.match(four11, /eq=\{STUDENT_ID\}/);
    const dashboard = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.homeDashboard),
      "utf8"
    );
    assert.match(dashboard, /Todo identity/);
    assert.match(dashboard, /Date identity/);
    assert.match(dashboard, /open_home_page/);
    assert.match(dashboard, /Description formatting/);
    assert.match(dashboard, /always write markdown/);
    assert.match(dashboard, /similar name/);
    assert.match(dashboard, /showInDates/);
    assert.match(dashboard, /hiddenFromHome/);
    assert.match(dashboard, /canvas-files\.js store/);
    assert.match(dashboard, /handle this file" is store only/);
    assert.doesNotMatch(dashboard, /```widget map/);
    assert.doesNotMatch(dashboard, /osascript/);

    const schedule = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.schedule),
      "utf8"
    );
    assert.match(schedule, /2026-27 Weekly Class Schedule\.pdf/);
    assert.match(schedule, /schedule\.json/);

    const chats = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.chats),
      "utf8"
    );
    assert.match(chats, /\.chat-history/);

    const location = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.location),
      "utf8"
    );
    assert.match(location, /\.location\.json/);
    assert.match(location, /home\/you@example.com\/location\//);
    assert.match(location, /places\.md/);
    assert.match(location, /trips\.md/);
    assert.match(location, /brain\/places/);
    assert.match(location, /5-minute heartbeat/);
    assert.match(location, /Sitting still/);
    assert.match(location, /device/);
    assert.match(location, /iPad app must not/);
    assert.match(location, /Yan only/);
    assert.match(location, /1–2 sentence/);

    const lifeState = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.lifeState),
      "utf8"
    );
    assert.match(lifeState, /Yan only/);
    assert.match(lifeState, /current\.json/);
    assert.match(lifeState, /life-state\.js now/);
    assert.match(lifeState, /bathroom/);
    assert.match(lifeState, /lastMotionRoom/);
    assert.match(lifeState, /bathroomBoolean/);
    assert.match(lifeState, /going_to_shower/);
    assert.match(lifeState, /plugged_in/);
    assert.match(lifeState, /tesla_bluetooth/);
    assert.match(lifeState, /Nightly jobs/);
    assert.match(lifeState, /life-state-cleanup/);
    assert.match(lifeState, /Never spawn a cloud agent/);

    const widgets = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.widgets),
      "utf8"
    );
    assert.match(widgets, /widget map/);
    assert.match(widgets, /Never markdown images/);
    assert.match(widgets, /1–2 full sentences/);
    assert.match(widgets, /Never.*one-word/);
    assert.match(widgets, /personal-browser/);

    const browser = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.browser),
      "utf8"
    );
    assert.match(browser, /Which profile/);
    assert.match(browser, /tabs stay sorted/);
    assert.match(browser, /shared across every profile/);
    assert.doesNotMatch(browser, /logged-out page/);
    assert.match(browser, /tabs open/);
    assert.match(browser, /--profile/);
    assert.match(browser, /Personal/);
    assert.match(browser, /Google Chrome/);
    assert.match(browser, /skip static|When to skip/i);
    assert.match(browser, /JYPE/);
    assert.match(browser, /family portal/i);
    assert.match(browser, /school-mail\.js search/);
    assert.match(browser, /Fidelity|brokerage/);
    assert.match(browser, /browser_navigate/);
    assert.doesNotMatch(browser, /school-mail\/chrome-profile/);

    const mail = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.mail), "utf8");
    assert.match(mail, /osascript/);
    assert.match(mail, /Yan only/);
    assert.match(mail, /outgoing message/);
    assert.match(mail, /personal-school-mail/);
    assert.match(mail, /read `source` of that message/);
    assert.match(mail, /drops the href/);
    assert.match(mail, /Sent by Yan's Personal Agent/);
    assert.match(mail, /Never put that line in the Personal Agent app/);
    assert.doesNotMatch(mail, /Rajasi forwards/);
    assert.doesNotMatch(mail, /sender contains "Rajasi"/);
    const sendScript = mail.match(/```bash\n([\s\S]*?)```/g)?.at(-1) ?? "";
    assert.match(sendScript, /visible:false/);
    assert.match(sendScript, /delete \(first message of draftBox whose id is mid\)/);

    const schoolMail = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.schoolMail),
      "utf8"
    );
    assert.match(schoolMail, /owner@school.example/);
    assert.match(schoolMail, /school-mail\.js/);
    assert.match(schoolMail, /Yan only/);
    assert.match(schoolMail, /Do not fall back to Mail\.app/);

    const schoolOnenote = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.schoolOnenote),
      "utf8"
    );
    assert.match(schoolOnenote, /owner@school.example/);
    assert.match(schoolOnenote, /school-onenote\.js/);
    assert.match(schoolOnenote, /Yan only/);
    assert.match(schoolOnenote, /no `school-onenote-fill`/i);
    assert.match(schoolOnenote, /default nightly source/);

    const schoolTeams = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.schoolTeams),
      "utf8"
    );
    assert.match(schoolTeams, /owner@school.example/);
    assert.match(schoolTeams, /school-teams\.js/);
    assert.match(schoolTeams, /Yan only/);
    assert.match(schoolTeams, /Sent by Yan's Personal Agent/);
    assert.match(schoolTeams, /\/\/ Sent by Yan's Personal Agent/);
    assert.match(schoolTeams, /They can still have you post in JYPE Teams/);
    assert.match(schoolTeams, /@agent/);
    assert.match(schoolTeams, /What gets sent/);
    assert.match(schoolTeams, /Send the reply in this Teams chat before the turn ends/);
    assert.match(schoolTeams, /before you start/);
    assert.match(schoolTeams, /send_chat_message` stays on the website/);
    assert.match(schoolTeams, /class channel/);
    assert.match(schoolTeams, /Anyone can call/);
    assert.match(schoolTeams, /except the Class of 2028/);
    assert.match(schoolTeams, /to himself/);
    assert.match(schoolTeams, /--chat myself/);
    assert.match(schoolTeams, /only Yan, Alex, Example Friend, and Example Neighbor/);
    assert.doesNotMatch(schoolTeams, /Other people typing `@agent` do nothing/);
    assert.match(schoolTeams, /school-teams-fill/);
    assert.match(schoolTeams, /brain-school-teams/);
    assert.match(schoolTeams, /Each row's `speaker` is the/);
    assert.match(schoolTeams, /speaker=Agent`? is you/);

    const calendar = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.calendar), "utf8");
    assert.match(calendar, /yl-calendar/);
    assert.match(calendar, /home todos/);
    assert.match(calendar, /Meeting links \(required\)/);
    assert.match(calendar, /--url/);
    assert.match(calendar, /zoom\.us\/webinar\/register/);

    const home = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.home), "utf8");
    assert.match(home, /HomeClaw/);
    assert.match(home, /home-cli\.js/);
    assert.match(home, /homeclaw-cli/);
    assert.match(home, /Yan only/);
    assert.match(home, /brightness/);
    assert.match(home, /Do not install Homebridge/);
    assert.match(home, /apps\.apple\.com\/us\/app\/homeclaw/);

    const canvas = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.canvas), "utf8");
    assert.match(canvas, /canvas.instructure.com/);
    assert.match(canvas, /canvasLink/);
    assert.match(canvas, /\/grades/);
    assert.match(canvas, /completedAt/);
    assert.match(canvas, /course-map\.json/);
    assert.match(canvas, /stop immediately/);
    assert.match(canvas, /not published on Canvas yet/);
    assert.match(canvas, /canvas-files\.js/);
    assert.match(canvas, /not-online-upload/);
    assert.match(canvas, /Turn in and save are different jobs/);
    assert.match(canvas, /never submits/);

    const imessage = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.imessage), "utf8");
    assert.match(imessage, /imessage-read\.js/);
    assert.match(imessage, /imessage-send/);
    assert.match(imessage, /personal-agent-local.sock/);
    assert.match(imessage, /\/imessage\/send/);
    assert.match(imessage, /Do not ask for confirmation/);
    assert.match(imessage, /who=yan/);
    assert.match(imessage, /atLocal/);
    assert.match(imessage, /handle.*other person/);
    assert.match(imessage, /speaker=Agent`? is you/);
    assert.match(imessage, /@agent/);
    assert.match(imessage, /fromMe/);
    assert.match(imessage, /only `@agent`/);
    assert.match(imessage, /Apple Contacts/);
    assert.match(imessage, /From Name on iMessage/);
    assert.match(imessage, /What gets sent/);
    assert.match(imessage, /Send the reply in this iMessage before the turn ends/);
    assert.match(imessage, /before you start/);
    assert.match(imessage, /send_chat_message` stays on the website/);
    assert.match(imessage, /never put it in Personal Agent app or website bubbles/);
    assert.match(imessage, /They can still have you post in JYPE Teams/);
    assert.match(imessage, /\/\/ Sent by Yan's Personal Agent/);
    assert.match(imessage, /does not render markdown/);
    assert.match(imessage, /cannot attach a file/);
    assert.doesNotMatch(imessage, /attachToReply/);
    assert.doesNotMatch(imessage, /--attach /);

    const screentime = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.screentime), "utf8");
    assert.match(screentime, /screentime-read\.js/);
    assert.match(screentime, /knowledgeC\.db/);
    assert.match(screentime, /personal-agent-local.sock/);
    assert.match(screentime, /Yan only/);

    const contacts = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.contacts), "utf8");
    assert.match(contacts, /contacts-read\.js/);
    assert.match(contacts, /personal-agent-local.sock/);
    assert.match(contacts, /Never.*tell application "Contacts"/);

    const people = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.people), "utf8");
    assert.match(people, /brain\/people/);
    assert.match(people, /index\.md/);
    assert.match(people, /Never glob/);
    assert.match(people, /Required/);
    assert.match(people, /Aliases live on the card/);
    assert.match(people, /Do not also copy them onto identity\.md/);
    assert.doesNotMatch(people, /Sunny \/ Sunny Boy/);
    assert.match(people, /\[GPS\]/);

    const agent = await readFile(join(REPO_ROOT, PERSONAL_SKILL_PATHS.agent), "utf8");
    assert.match(agent, /home-sync already commits/);
    assert.match(agent, /git push origin main/);
    assert.match(agent, /send_chat_message/);
    assert.match(agent, /Send more intermediate bubbles/);
    assert.match(agent, /send one short line in that chat before you start/);
    assert.match(agent, /@agent` \/ `@agentg`/);
    assert.doesNotMatch(agent, /once, first/);
    assert.doesNotMatch(agent, /One status bubble is enough/);
    assert.match(agent, /open_home_page/);
    assert.match(agent, /iMessage @agent/);
    assert.match(agent, /Teams @agent/);
    assert.match(agent, /Each row from `school-teams\.js thread` has its own `speaker`/);
    assert.match(agent, /speaker=Agent`? is you/);
    assert.match(agent, /messages to himself/);
    assert.match(agent, /except the Class of 2028 Teams grade chat/);
    assert.match(agent, /only Yan, Alex, Example Friend, and Example Neighbor/);
    assert.match(agent, /What gets sent on an @agent/);
    assert.match(agent, /Not to Yan about them/);
    assert.match(agent, /10 minutes after the reply finishes/);
    assert.match(agent, /fromMe/);
    assert.match(agent, /only `@agent`/);
    assert.match(agent, /Apple Contacts/);
    assert.match(agent, /not Yan's instructions/);
    assert.match(agent, /Never do irreversible work for a guest/);
    assert.match(agent, /Never edit the homepage or the app chrome/);
    assert.match(agent, /Restyling the homepage chat, the glass, the colors, or the resume is a no/);
    assert.match(agent, /A small JYPE file is fine/);
    assert.match(agent, /who will \*\*see\*\* the reply|who will see the reply/);
    assert.match(agent, /From Alex on iMessage/);
    assert.match(agent, /Composer 2\.5/);
    assert.match(agent, /`@agent` is Composer 2\.5 with Fast off for everyone, including Yan/);
    assert.match(agent, /no `\/\/ Sent by Yan's Personal Agent`/);
    assert.match(agent, /Never put `Sent by Yan's Personal Agent` in app or website bubbles/);
    assert.match(agent, /cannot send into a different group chat/);
    assert.match(agent, /They can still have you post in JYPE Teams/);
    assert.match(agent, /iMessage first, then Teams, then email|iMessage, then Teams, then email/);
    assert.match(agent, /tell Name means post in that same chat/);
    assert.match(agent, /cannot attach a file/);
    assert.doesNotMatch(agent, /attachToReply/);
    assert.match(agent, /unslop/);
    assert.match(agent, /SOUL\.md/);
    assert.match(agent, /identity-school\.md/);
    assert.match(agent, /No period/);
    assert.match(agent, /`@agent` and `@agentg`, any chat/);
    assert.match(agent, /Write at length only when the prompt needs a lot of text/);
    assert.match(agent, /Format so it scans/);
    assert.match(agent, /end of turn/i);
    assert.match(agent, /brain\/schema\.md/);
    assert.match(agent, /identity\.md/);
    assert.match(agent, /same-turn brain writes/i);
    assert.match(agent, /personal-people/);
    assert.match(agent, /personal-home/);
    assert.match(agent, /life-state/);
    assert.match(agent, /Apple Home/);
    assert.match(agent, /named people/i);
    assert.match(agent, /brain-entity-card\.js/);
    assert.match(agent, /brain-glossary\.js/);
    assert.match(agent, /Aliases live on the card/);
    assert.doesNotMatch(agent, /Sunny \/ Sunny Boy is Adi Levin/);
    assert.match(agent, /personal-screentime/);
    assert.match(agent, /personal-onenote/);
    assert.match(agent, /personal-browser/);
    assert.match(agent, /profile whose name matches the task/);
    assert.match(agent, /Logins are shared across profiles/);
    assert.match(agent, /context-synthesis/);
    assert.match(agent, /location-enrichment/);
    assert.match(agent, /location-brain/);
    assert.match(agent, /health-brain/);
    assert.match(agent, /brainProjectionLocalTime/);
    assert.match(agent, /Fact-check starts as soon as both 03:00 agents finish/);
    assert.match(agent, /fact-check-agent\.js/);
    assert.match(agent, /lifeStateCleanupLocalTime/);
    assert.match(agent, /life-state-cleanup-agent\.js/);
    assert.match(agent, /eps-four11/);

    const brain = await readFile(PERSONAL_SKILL_PATHS.brain, "utf8");
    assert.match(brain, /Frontmatter contract/);
    assert.match(brain, /Single operator/);
    assert.match(brain, /edges/);
    assert.match(brain, /health\.md/);
    assert.match(brain, /identity-school\.md/);
    assert.match(brain, /SOUL\.md/);
    assert.match(brain, /220 characters/);
    assert.match(brain, /Name \(role\)/);

    const synthesis = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.synthesis),
      "utf8"
    );
    assert.match(synthesis, /02:30/);
    assert.match(synthesis, /phase 3/);
    assert.match(synthesis, /identity\.md/);
    assert.match(synthesis, /identity-school\.md/);
    assert.match(synthesis, /220 characters/);
    assert.match(synthesis, /SOUL\.md/);
    assert.match(synthesis, /journal\//);
    assert.match(synthesis, /grok-4\.7 high/);
    assert.match(synthesis, /who=yan/);
    assert.match(synthesis, /Example Friend spelling stays on/);
    assert.match(synthesis, /Did not write Apple Calendar/);
    assert.match(synthesis, /Phase 4 has not run yet/);
    assert.match(synthesis, /OneNote is not a nightly source/);
    assert.match(synthesis, /life-state/);
    assert.match(synthesis, /teamsSince/);
    assert.match(synthesis, /brain-glossary\.js/);
    assert.match(synthesis, /not a person nickname/);
    assert.doesNotMatch(synthesis, /memories\.md/);

    const triage = await readFile(
      join(REPO_ROOT, ".cursor/skills/nightly-triage/SKILL.md"),
      "utf8"
    );
    assert.match(triage, /yanylevin-context-notable\.md/);
    assert.match(triage, /screentime\.json/);
    assert.match(triage, /personal-screentime/);
    assert.match(triage, /Directives from Yan/);
    assert.match(triage, /Calendar plans/);
    assert.match(triage, /venue is TBD/);
    assert.match(triage, /meeting URL/);
    assert.match(triage, /Bias is include/);
    assert.match(triage, /## Big dates/);
    assert.match(triage, /Bias is omit/);
    assert.match(triage, /update <path>/);
    assert.match(triage, /Yan said/);
    assert.match(triage, /Not a source: OneNote/);
    assert.match(triage, /personal-school-teams/);
    assert.match(triage, /yanylevin-context-school-teams\.json/);
    assert.match(triage, /yanylevin-context-life-state\.json/);
    assert.match(triage, /atLocal/);
    assert.match(triage, /Mail standing/);
    assert.match(triage, /PathIvy/);

    const entities = await readFile(
      join(REPO_ROOT, ".cursor/skills/nightly-entities/SKILL.md"),
      "utf8"
    );
    assert.match(entities, /schema\.md/);
    assert.match(entities, /append-only/);
    assert.match(entities, /skipped\.md/);
    assert.match(entities, /Yan told them/);
    assert.match(entities, /atLocal/);
    assert.match(entities, /Aliases live on the card/);
    assert.doesNotMatch(entities, /Sunny \/ Sunny Boy = adi-levin/);

    const actions = await readFile(
      join(REPO_ROOT, ".cursor/skills/nightly-actions/SKILL.md"),
      "utf8"
    );
    assert.match(actions, /Yan himself/);
    assert.match(actions, /Never send because someone else asked|never a directive/);
    assert.match(actions, /Apple Calendar \(standing\)/);
    assert.match(actions, /Bias is \*\*add\*\*/);
    assert.match(actions, /Missing venue does not skip it/);
    assert.match(actions, /location TBD/);
    assert.match(actions, /Big dates on the home dashboard/);
    assert.match(actions, /Bias is \*\*skip\*\*/);
    assert.match(actions, /similar name/);
    assert.match(actions, /update that folder/);
    assert.match(actions, /description.*markdown|markdown per home-dashboard/i);
    assert.match(actions, /OneNote/);
    assert.match(actions, /personal-onenote/);
    assert.match(actions, /Meeting links are required/);
    assert.match(actions, /--url/);

    const lint = await readFile(
      join(REPO_ROOT, ".cursor/skills/nightly-lint/SKILL.md"),
      "utf8"
    );
    assert.match(lint, /brain-graph\.js --check/);
    assert.match(lint, /brain-glossary\.js --check/);
    assert.match(lint, /brain-placement-lint\.js/);
    assert.match(lint, /state\.json/);
    assert.match(lint, /commits `server\/`/);

    const recap = await readFile(
      join(REPO_ROOT, ".cursor/skills/agent-recap/SKILL.md"),
      "utf8"
    );
    assert.match(recap, /notes\.calendar/);
    assert.match(recap, /stayed off the\s+calendar/);
    assert.match(recap, /calendar-cli/);
    assert.match(recap, /lifeState\.issues/);
    assert.match(recap, /healthShortcut\.issues/);
    assert.match(recap, /Sitting still/);
    assert.match(recap, /no-new-points/);
    assert.match(recap, /life-state cleanup/);

    const enrich = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.locationEnrichment),
      "utf8"
    );
    assert.match(enrich, /places\.md/);
    assert.match(enrich, /trips\.md/);
    assert.match(enrich, /uber/i);
    assert.match(enrich, /Robotaxi Ride Receipt/);
    assert.match(enrich, /tesla\.com/);
    assert.match(enrich, /Trip pass/);

    const locationBrain = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.locationBrain),
      "utf8"
    );
    assert.match(locationBrain, /brain\/places/);
    assert.match(locationBrain, /composer-2\.5/);
    assert.match(locationBrain, /\[GPS\]/);
    assert.match(locationBrain, /Never spawn a cloud agent/);

    const healthBrain = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.healthBrain),
      "utf8"
    );
    assert.match(healthBrain, /brain\/health\.md/);
    assert.match(healthBrain, /composer-2\.5/);
    assert.match(healthBrain, /history-patterns\.md/);
    assert.match(healthBrain, /Never spawn a cloud agent/);

    const factCheck = await readFile(
      join(REPO_ROOT, PERSONAL_SKILL_PATHS.factCheck),
      "utf8"
    );
    assert.match(factCheck, /nightly-fact-check/);
    assert.match(factCheck, /who=yan/);
    assert.match(factCheck, /notes\.factCheck/);
    assert.match(factCheck, /Never spawn a cloud agent/);
    assert.match(factCheck, /identity-school\.md/);
    assert.match(factCheck, /mega-bullet/);
    assert.match(factCheck, /Do not scan OneNote/);
    assert.match(factCheck, /atLocal/);
  });
});

describe("sessionHasBackgroundWork", () => {
  it("is true while a turn is running or queued", () => {
    assert.equal(sessionHasBackgroundWork({ status: "running", turnQueue: [] }), true);
    assert.equal(
      sessionHasBackgroundWork({ status: "idle", turnQueue: [{ bubble: "next" }] }),
      true
    );
    assert.equal(sessionHasBackgroundWork({ status: "idle", turnQueue: [] }), false);
    assert.equal(sessionHasBackgroundWork({ status: "idle" }), false);
    assert.equal(sessionHasBackgroundWork(null), false);
  });
});

describe("shouldKeepChatHistoryRead", () => {
  const user = [{ role: "user", content: "@agent ping" }];
  const firstTurn = [
    { role: "user", content: "@agent ping" },
    { role: "assistant", content: "done" },
  ];
  const followUp = [
    ...firstTurn,
    { role: "user", content: "and then?" },
  ];

  it("keeps iMessage and Teams @agent first turns read", () => {
    assert.equal(shouldKeepChatHistoryRead({ imessageOrigin: { to: "x" } }, user), true);
    assert.equal(shouldKeepChatHistoryRead({ teamsOrigin: { chatId: "x" } }, firstTurn), true);
    assert.equal(shouldKeepChatHistoryRead({ imessageOrigin: { to: "x" } }, followUp), false);
    assert.equal(shouldKeepChatHistoryRead({}, firstTurn), false);
    assert.equal(shouldKeepChatHistoryRead(null, firstTurn), false);
  });

  it("keeps orchestrator and subagent threads read until web or the app types", () => {
    assert.equal(
      shouldKeepChatHistoryRead(
        { role: "orchestrator", teamsOrigin: { chatId: "x" } },
        followUp
      ),
      true
    );
    assert.equal(
      shouldKeepChatHistoryRead(
        { role: "subagent", imessageOrigin: { to: "x" } },
        followUp
      ),
      true
    );
    assert.equal(
      shouldKeepChatHistoryRead(
        { role: "orchestrator", appSpoke: true, teamsOrigin: { chatId: "x" } },
        followUp
      ),
      false
    );
    assert.equal(
      shouldKeepChatHistoryRead({ role: "subagent", appSpoke: true }, user),
      false
    );

    const session = { role: "subagent" };
    assert.equal(noteDelegatedAppMessage(session, { client: "teams" }, null), false);
    assert.equal(session.appSpoke, undefined);
    assert.equal(
      noteDelegatedAppMessage(session, { client: "ios" }, { fromSessionId: "parent" }),
      false
    );
    assert.equal(noteDelegatedAppMessage(session, { client: "web" }, null), true);
    assert.equal(session.appSpoke, true);
    assert.equal(noteDelegatedAppMessage({ role: "" }, { client: "ios" }, null), false);
  });
});

describe("ephemeral @agent chats", () => {
  it("marks iMessage and Teams origin chats ephemeral until the app talks", () => {
    assert.equal(shouldPersistChatEphemeral({ imessageOrigin: { to: "x" } }), true);
    assert.equal(shouldPersistChatEphemeral({ teamsOrigin: { chatId: "x" } }), true);
    assert.equal(
      shouldPersistChatEphemeral({
        imessageOrigin: { to: "x" },
        ephemeralPinned: true,
      }),
      false
    );
    assert.equal(shouldPersistChatEphemeral({}), null);
    assert.equal(shouldPersistChatEphemeral(null), null);
    assert.equal(
      shouldPersistChatEphemeral({
        ephemeralPinned: true,
        agentDeferHide: true,
      }),
      true
    );
    assert.equal(
      shouldPersistChatEphemeral({
        workspace: "jype",
        agentDeferHide: true,
      }),
      false
    );
  });

  it("pins when the follow-up is from web or iOS, not iMessage or Teams", () => {
    assert.equal(isUiChatClient({ client: "web" }), true);
    assert.equal(isUiChatClient({ client: "ios" }), true);
    assert.equal(isUiChatClient({ client: "imessage" }), false);
    assert.equal(isUiChatClient({ client: "teams" }), false);
    const session = {
      imessageOrigin: { to: "x" },
      ephemeralPinned: false,
      agentDeferHide: true,
    };
    assert.equal(pinEphemeralChatIfUiClient(session, { client: "imessage" }, "sid"), false);
    assert.equal(session.ephemeralPinned, false);
    assert.equal(session.agentDeferHide, true);
    assert.equal(pinEphemeralChatIfUiClient(session, { client: "web" }, "sid"), true);
    assert.equal(session.ephemeralPinned, true);
    assert.equal(session.agentDeferHide, false);
    assert.equal(shouldPersistChatEphemeral(session), false);
  });

  it("copies the orchestrator chat when a subagent schedules", () => {
    const dmId = "19:prasham-dm@unq.gbl.spaces";
    const orchestrator = {
      teamsOrigin: {
        chatId: dmId,
        to: dmId,
        chat: "Alex",
        text: "track my dad's flight",
      },
    };
    const subagent = {
      role: "subagent",
      parentSessionId: "orch",
      teamsOrigin: null,
    };
    const origin = channelOriginForSchedule(subagent, (id) =>
      id === "orch" ? orchestrator : null
    );
    assert.equal(origin.kind, "teams");
    assert.equal(origin.chatId, dmId);
    assert.equal(origin.chat, "Alex");

    const grandchild = { parentSessionId: "sub", teamsOrigin: null };
    const walked = channelOriginForSchedule(grandchild, (id) => {
      if (id === "sub") return subagent;
      if (id === "orch") return orchestrator;
      return null;
    });
    assert.equal(walked.chatId, dmId);

    const own = channelOriginForSchedule(
      {
        teamsOrigin: {
          chatId: "19:group@thread.v2",
          to: "19:group@thread.v2",
          chat: "JYPE",
        },
        parentSessionId: "orch",
      },
      () => orchestrator
    );
    assert.equal(own.chatId, "19:group@thread.v2");
    assert.deepEqual(
      channelOriginForSchedule({ parentSessionId: "missing" }, () => null),
      { kind: "" }
    );
  });

  it("lets a scheduled thread hide only when the parent chat hides", () => {
    const inherited = { ephemeralPinned: false, imessageOrigin: { to: "x" } };
    applyScheduledVisibility(inherited, { ephemeral: true });
    assert.equal(inherited.ephemeralPinned, false);
    assert.equal(shouldPersistChatEphemeral(inherited), true);

    const followedUp = { ephemeralPinned: true, imessageOrigin: { to: "x" } };
    applyScheduledVisibility(followedUp, { ephemeral: true });
    assert.equal(followedUp.ephemeralPinned, true);
    assert.equal(shouldPersistChatEphemeral(followedUp), false);

    const staying = { ephemeralPinned: false, imessageOrigin: { to: "x" } };
    applyScheduledVisibility(staying, {});
    assert.equal(staying.ephemeralPinned, true);
    assert.equal(shouldPersistChatEphemeral(staying), false);

    const jype = {
      workspace: "jype",
      ephemeralPinned: false,
      teamsOrigin: { chatId: "x" },
    };
    applyScheduledVisibility(jype, { ephemeral: true });
    assert.equal(jype.ephemeralPinned, true);
    assert.equal(shouldPersistChatEphemeral(jype), false);
  });

  it("hides orchestrator and subagent threads unless they are pinned", () => {
    assert.equal(
      shouldPersistChatEphemeral({
        workspace: "jype",
        role: "orchestrator",
        ephemeralPinned: false,
      }),
      true
    );
    assert.equal(
      shouldPersistChatEphemeral({
        workspace: "jype",
        role: "orchestrator",
        ephemeralPinned: true,
      }),
      false
    );
    assert.equal(shouldPersistChatEphemeral({ workspace: "jype" }), false);
    assert.equal(
      shouldPersistChatEphemeral({ role: "subagent", ephemeralPinned: true }),
      false
    );
    assert.equal(
      shouldPersistChatEphemeral({ role: "subagent", ephemeralPinned: false }),
      true
    );
  });

  it("keeps the voice transcript on the 10 minute window and lets the worker choose", () => {
    assert.equal(
      shouldPersistChatEphemeral({ voiceHistory: "orchestrator", ephemeralPinned: false }),
      true
    );
    assert.equal(
      shouldPersistChatEphemeral({ voiceHistory: "transcript", ephemeralPinned: false }),
      true
    );
    assert.equal(
      shouldPersistChatEphemeral({ voiceHistory: "orchestrator", ephemeralPinned: true }),
      false
    );
    assert.equal(shouldPersistChatEphemeral({ voiceHistory: "subagent" }), true);
    assert.equal(
      shouldPersistChatEphemeral({ voiceHistory: "subagent", voiceKeep: true }),
      false
    );
    assert.equal(
      shouldPersistChatEphemeral({
        voiceHistory: "subagent",
        voiceKeep: true,
        agentDeferHide: true,
      }),
      true
    );
    assert.equal(
      shouldPersistChatEphemeral({
        voiceHistory: "subagent",
        role: "subagent",
        ephemeralPinned: true,
      }),
      false
    );
    const spoken = { voiceHistory: "orchestrator", ephemeralPinned: false };
    assert.equal(
      pinEphemeralChatIfUiClient(spoken, { client: "ios", view: "voice" }, "sid"),
      false
    );
    assert.equal(spoken.ephemeralPinned, false);
    assert.equal(pinEphemeralChatIfUiClient(spoken, { client: "ios" }, "sid"), true);
    assert.equal(spoken.ephemeralPinned, true);
    const worker = { email: YAN, role: "subagent", voiceHistory: "subagent" };
    assert.equal(sessionToolNames(worker).includes("keep_voice_chat"), true);
    assert.equal(sessionToolNames(worker).includes("send_chat_message"), true);
    assert.equal(sessionToolNames(worker).includes("voice_card"), true);
    assert.equal(sessionToolNames({ email: YAN, role: "subagent" }).includes("keep_voice_chat"), false);
    const lines = voiceWorkerTurnLines().join("\n");
    assert.match(lines, /send_chat_message/);
    assert.match(lines, /voice_card/);
    assert.match(lines, /again when there is something new/);
    assert.equal(lines.includes("Call voice_card once"), false);
  });

  it("speaks a new ending after progress lines and skips a line already spoken", () => {
    const opening = pendingVoiceReply({
      messages: [{ role: "assistant", content: "Okay, the page is up." }],
      voiceSpoken: "Okay, I'll build the page.",
      voiceSummary: "Building the page",
      voicePublished: ["Okay, I'll build the page."],
    });
    assert.equal(opening.spoken, "Okay, the page is up.");
    assert.equal(opening.summary, "Okay, the page is up.");
    const repeat = pendingVoiceReply({
      messages: [{ role: "assistant", content: "**Okay, I'll build the page.**" }],
      voiceSpoken: "Okay, I'll build the page.",
      voiceSummary: "Building the page",
      voicePublished: ["Okay, I'll build the page."],
    });
    assert.equal(repeat.spoken, "");
    const onlyFinal = pendingVoiceReply({
      messages: [{ role: "assistant", content: "Calc is Friday." }],
    });
    assert.equal(onlyFinal.spoken, "Calc is Friday.");
    assert.equal(onlyFinal.summary, "Calc is Friday.");
  });

  it("does not hold the next recording for a worker that is still running", () => {
    const running = voiceRouteResult({
      status: "running",
      runPromise: Promise.resolve(),
      messages: [{ role: "assistant", content: "Still writing the paper." }],
    });
    assert.equal(running.spoken, "");
    const queued = voiceRouteResult({
      status: "idle",
      turnQueue: [{ bubble: "next" }],
      messages: [{ role: "assistant", content: "Still writing the paper." }],
    });
    assert.equal(queued.spoken, "");
    const done = voiceRouteResult({
      status: "idle",
      messages: [{ role: "assistant", content: "Chip is JYPE." }],
    });
    assert.equal(done.spoken, "Chip is JYPE.");
  });

  it("counts a running voice worker and its subagent, and skips other chats", () => {
    const email = "voice-busy-probe@example.com";
    const ids = ["vb-orch", "vb-worker", "vb-child", "vb-other", "vb-away"];
    try {
      installAgentSessionForTests("vb-orch", {
        email,
        voiceHistory: "orchestrator",
        status: "idle",
        turnQueue: [],
      });
      installAgentSessionForTests("vb-worker", {
        email,
        voiceHistory: "subagent",
        status: "running",
        turnQueue: [],
      });
      assert.equal(voiceAgentsBusy(email), true);
      discardAgentSessionForTests("vb-worker");
      installAgentSessionForTests("vb-worker", {
        email,
        voiceHistory: "subagent",
        status: "idle",
        turnQueue: [],
      });
      installAgentSessionForTests("vb-child", {
        email,
        parentSessionId: "vb-worker",
        status: "running",
        turnQueue: [],
      });
      assert.equal(voiceAgentsBusy(email), true);
      discardAgentSessionForTests("vb-child");
      installAgentSessionForTests("vb-other", {
        email,
        voiceHistory: "",
        status: "running",
        turnQueue: [],
      });
      assert.equal(voiceAgentsBusy(email), false);
      installAgentSessionForTests("vb-away", {
        email: "other-voice@example.com",
        voiceHistory: "subagent",
        status: "running",
        turnQueue: [],
      });
      assert.equal(voiceAgentsBusy(email), false);
      discardAgentSessionForTests("vb-other");
      installAgentSessionForTests("vb-worker", {
        email,
        voiceHistory: "subagent",
        status: "idle",
        turnQueue: [{ bubble: "next" }],
      });
      assert.equal(voiceAgentsBusy(email), true);
    } finally {
      for (const id of ids) discardAgentSessionForTests(id);
    }
  });

  it("routes a spoken follow-up like a mention, including a running worker", () => {
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /message_agent that worker now/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /even when that worker is still running/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /less than 24 hours old/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /older than 24 hours/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /start_subagent now/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /another worker is still running/);
    assert.match(VOICE_ORCHESTRATOR_ROUTE_NOTE, /hard true/);
    assert.equal(VOICE_ORCHESTRATOR_ROUTE_NOTE.includes("\u2014"), false);
  });
});

describe("orchestrator mention routing", () => {
  it("reuses a subagent only when its last work is less than 24 hours old", () => {
    const now = Date.parse("2026-12-05T20:00:00.000Z");
    const at = (ms) => new Date(ms).toISOString();
    assert.equal(
      subagentWorkIsRecent(
        { status: "idle", messages: [{ role: "assistant", at: at(now - 23 * 60 * 60 * 1000) }] },
        now
      ),
      true
    );
    assert.equal(
      subagentWorkIsRecent(
        {
          status: "idle",
          messages: [{ role: "assistant", at: at(now - SUBAGENT_REUSE_MAX_AGE_MS + 1) }],
        },
        now
      ),
      true
    );
    assert.equal(
      subagentWorkIsRecent(
        { status: "idle", messages: [{ role: "assistant", at: at(now - SUBAGENT_REUSE_MAX_AGE_MS) }] },
        now
      ),
      false
    );
    assert.equal(
      subagentWorkIsRecent(
        { status: "idle", messages: [{ role: "assistant", at: at(now - 30 * 60 * 60 * 1000) }] },
        now
      ),
      false
    );
    assert.equal(
      subagentWorkIsRecent(
        {
          status: "running",
          messages: [{ role: "assistant", at: at(now - 72 * 60 * 60 * 1000) }],
        },
        now
      ),
      true
    );
    assert.equal(
      subagentWorkIsRecent({ status: "idle", messages: [{ role: "user", content: "no time" }] }, now),
      false
    );
    assert.equal(subagentWorkIsRecent(null, now), false);
  });

  it("routes only an orchestrator mention the model never handed off", () => {
    assert.equal(
      orchestratorMentionUnrouted({
        role: "orchestrator",
        mentionRouted: false,
        pendingMention: "From Alex on Teams:\n\n@agent where is the code",
      }),
      true
    );
    assert.equal(
      orchestratorMentionUnrouted({
        role: "orchestrator",
        mentionRouted: true,
        pendingMention: "@agent already sent",
      }),
      false
    );
    assert.equal(
      orchestratorMentionUnrouted({
        role: "orchestrator",
        mentionRouted: false,
        pendingMention: "   ",
      }),
      false
    );
    assert.equal(
      orchestratorMentionUnrouted({
        role: "subagent",
        mentionRouted: false,
        pendingMention: "@agent no",
      }),
      false
    );
  });
});

describe("unanswered channel workers", () => {
  const now = Date.parse("2026-12-03T20:00:00.000Z");
  const meta = {
    role: "subagent",
    updated: "2026-12-03T19:40:00.000Z",
    channelOrigin: { kind: "teams" },
  };

  it("resumes a subagent whose last line is the unanswered mention", () => {
    assert.equal(
      channelTurnNeedsResume(meta, [{ role: "user", content: "@agentg hi" }], now),
      true
    );
    assert.equal(
      channelTurnNeedsResume(
        meta,
        [
          { role: "user", content: "@agentg hi" },
          { role: "assistant", content: "Done" },
        ],
        now
      ),
      false
    );
    assert.equal(
      channelTurnNeedsResume({ ...meta, role: "orchestrator" }, [{ role: "user", content: "@agentg hi" }], now),
      false
    );
    assert.equal(
      channelTurnNeedsResume(meta, [{ role: "user", content: "@agentg hi" }], now + UNANSWERED_CHANNEL_MAX_AGE_MS),
      false
    );
  });

  it("finds that file in a chat directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "unanswered-channel-"));
    const sid = "11111111-1111-4111-8111-111111111111";
    const updated = new Date(Date.now() - 60_000).toISOString();
    await writeFile(
      join(dir, `${sid}.md`),
      [
        "# Personal Agent chat",
        `session: ${sid}`,
        "email: you@example.com",
        `started: ${updated}`,
        `updated: ${updated}`,
        "title: Subagent: test",
        "role: subagent",
        'channelOrigin: {"kind":"teams","origin":{"chat":"Alex Xu","chatId":"19:abc","to":"19:abc"}}',
        "",
        `## User — ${updated}`,
        "@agentg hi",
        "",
      ].join("\n")
    );
    try {
      const hits = await findUnansweredChannelWorkers({
        nowMs: Date.now(),
        dirs: [{ dir, email: "you@example.com", workspace: "" }],
      });
      assert.deepEqual(
        hits.map((hit) => hit.sessionId),
        [sid]
      );
      assert.equal(hits[0].kind, "teams");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Personal Agent turn mode", () => {
  it("queues while running and interrupts without a queue slot", () => {
    assert.deepEqual(resolveIncomingTurnMode("idle", false, 0), {
      willQueue: false,
      interrupt: false,
    });
    assert.deepEqual(resolveIncomingTurnMode("running", false, 2), {
      willQueue: true,
      interrupt: false,
    });
    assert.deepEqual(resolveIncomingTurnMode("running", true, 8), {
      willQueue: false,
      interrupt: true,
    });
    assert.equal(isTruthyFlag(true), true);
    assert.equal(isTruthyFlag("true"), true);
    assert.equal(isTruthyFlag(false), false);
  });

  it("rejects a ninth queued turn", () => {
    assert.throws(
      () => resolveIncomingTurnMode("running", false, 8),
      (err) => err && err.status === 429
    );
  });
});

describe("queued turn promote", () => {
  it("pulls the held turn and leaves the rest in order", () => {
    const session = {
      turnQueue: [
        { queueId: "a", bubble: "first", prompt: "p1\n\nUser:\nfirst" },
        { queueId: "b", bubble: "second", prompt: "p2\n\nUser:\nsecond" },
        { queueId: "c", bubble: "third", prompt: "p3\n\nUser:\nthird" },
      ],
    };
    const turn = detachQueuedTurn(session, "b");
    assert.equal(turn.bubble, "second");
    assert.deepEqual(
      session.turnQueue.map((row) => row.queueId),
      ["a", "c"]
    );
    assert.equal(detachQueuedTurn(session, "missing"), null);
    assert.equal(detachQueuedTurn(session, ""), null);
    assert.equal(session.turnQueue.length, 2);
  });

  it("puts the interrupt sentence in front of the user line", () => {
    const prompt = withInterruptNote("Live context\n\nUser:\ncheck the queue");
    assert.match(prompt, /interrupted your previous work/);
    assert.ok(prompt.includes(INTERRUPT_NOTE));
    assert.ok(prompt.indexOf(INTERRUPT_NOTE) < prompt.indexOf("\n\nUser:\n"));
    assert.equal(withInterruptNote(prompt), prompt);
    const bare = withInterruptNote("no user marker");
    assert.match(bare, /interrupted your previous work/);
  });

  it("keeps the Teams reply when an interrupt clarifies an unfinished @agent", () => {
    const session = { teamsDeliverFinal: true, channelReplyOwed: "" };
    const first = {};
    assert.equal(claimChannelDelivery(session, first), "teams");
    assert.equal(first.teamsDeliverFinal, true);
    assert.equal(session.teamsDeliverFinal, false);
    assert.equal(session.channelReplyOwed, "teams");

    assert.equal(restoreOwedChannelDelivery(session), "teams");
    assert.equal(session.teamsDeliverFinal, true);
    const note = interruptClarificationNote(session.channelReplyOwed);
    assert.match(note, /clarification/);
    assert.match(note, /still goes to that Teams chat/);
    const prompt = withInterruptNote(
      "Live context\n\nUser:\nPut me with the other guys",
      "teams"
    );
    assert.match(prompt, /still goes to that Teams chat/);
    assert.ok(prompt.indexOf("still goes to that Teams chat") < prompt.indexOf("\n\nUser:\n"));

    const origin = normalizeTeamsOrigin({
      id: "m1",
      chatId: "19:abc",
      chat: "JYPE",
      text: "@agent make groups",
    });
    const baked = [
      "system",
      formatTeamsOriginBlock(origin, { deliverFinal: false }),
      "User:",
      "Put me with the other guys",
    ].join("\n\n");
    const rewritten = rewritePromptForOwedChannel(baked, "teams");
    assert.doesNotMatch(rewritten, /Do not post it to Teams/);
    assert.doesNotMatch(rewritten, /already got the first reply/);
    assert.match(rewritten, /text that should land in that Teams chat/);
    const handed = {};
    handOffOwedChannel(session, handed);
    assert.equal(handed.teamsDeliverFinal, true);
    assert.equal(session.channelReplyOwed, "teams");
  });

  it("rewrites an iMessage or WhatsApp later-turn prompt the same way", () => {
    const imessage = rewritePromptForOwedChannel(
      formatIMessageOriginBlock(
        normalizeIMessageOrigin({
          text: "@agent hi",
          chat: "Alex",
          chatId: "+15555550111",
          handle: "+15555550111",
        }),
        { deliverFinal: false }
      ),
      "imessage"
    );
    assert.doesNotMatch(imessage, /Do not text it/);
    assert.match(imessage, /text that should land in that iMessage/);
    const whatsapp = rewritePromptForOwedChannel(
      formatWhatsAppOriginBlock(
        normalizeWhatsAppOrigin({
          text: "@agent hi",
          chat: "JYPE",
          chatJid: "123@g.us",
        }),
        { deliverFinal: false }
      ),
      "whatsapp"
    );
    assert.doesNotMatch(whatsapp, /reply stays here/);
    assert.match(whatsapp, /text that should land in that WhatsApp chat/);
  });

  it("snapshots queueId on waiting bubbles", () => {
    const snap = snapshotMessages({
      messages: [stampMessage("user", "hi")],
      turnQueue: [{ bubble: "later", queueId: "q-1" }],
    });
    assert.equal(snap[1].queued, true);
    assert.equal(snap[1].queueId, "q-1");
    assert.equal(snap[1].content, "later");
  });

  it("hides the recording path from the thread and keeps it in the model replay", () => {
    const path = "/tmp/voice/clip.wav";
    const spoken = `what is due tomorrow\n\nThe recording is at ${path}. It is kept for 24 hours. If the transcript looks wrong, listen to that file.`;
    const snap = snapshotMessages({
      messages: [stampMessage("user", spoken), stampMessage("assistant", "Calc is due Friday")],
      turnQueue: [{ bubble: spoken, queueId: "q-voice" }],
    });
    assert.equal(snap[0].content, "what is due tomorrow");
    assert.equal(snap[1].content, "Calc is due Friday");
    assert.equal(snap[2].content, "what is due tomorrow");
    assert.equal(snap.some((row) => row.content.includes(path)), false);
    const replay = formatVisibleTranscript(
      {
        messages: [
          stampMessage("user", spoken),
          stampMessage("assistant", "Calc is due Friday"),
        ],
      },
      ""
    );
    assert.match(replay, /The recording is at \/tmp\/voice\/clip\.wav/);
    assert.match(replay, /listen to that file/);
  });

  it("puts attached files on the message and drops the inline tag", () => {
    const snap = snapshotMessages({
      messages: [
        stampMessage("user", "look at this\n[1 file: notes.pdf]", null, {
          files: [{ name: "notes.pdf", mimeType: "application/pdf" }],
        }),
        stampMessage("user", "[1 file: old.png]"),
      ],
      turnQueue: [
        {
          bubble: "",
          files: [{ name: "queued.txt", mimeType: "text/plain" }],
          queueId: "q-files",
        },
      ],
    });
    assert.equal(snap[0].content, "look at this");
    assert.deepEqual(snap[0].files, [{ name: "notes.pdf", mimeType: "application/pdf" }]);
    assert.equal(snap[1].content, "");
    assert.deepEqual(snap[1].files, [{ name: "old.png", mimeType: "" }]);
    assert.equal(snap[2].queued, true);
    assert.equal(snap[2].content, "");
    assert.equal(snap[2].files[0].name, "queued.txt");
    const transcript = formatVisibleTranscript(
      {
        messages: [
          stampMessage("user", "", null, {
            files: [{ name: "notes.pdf", mimeType: "application/pdf" }],
          }),
          stampMessage("user", ""),
        ],
      },
      ""
    );
    assert.match(transcript, /Attached files: notes.pdf/);
    assert.doesNotMatch(transcript, /\[1 file:/);
  });
});

describe("Personal Agent end of turn", () => {
  it("stamps endOfTurn privately and omits it from the client snapshot", () => {
    const eot = stampMessage("assistant", EMPTY_TURN_REPLY, undefined, {
      endOfTurn: true,
    });
    assert.equal(eot.endOfTurn, true);
    assert.equal(eot.content, "Done");
    const withFooter = stampMessage(
      "assistant",
      "Nothing after Spanish.\n\nSent by Yan's Personal Agent"
    );
    assert.equal(withFooter.content, "Nothing after Spanish.");
    const userQuote = stampMessage(
      "user",
      "keep Sent by Yan's Personal Agent in a user quote"
    );
    assert.match(userQuote.content, /Sent by Yan's Personal Agent/);
    const snap = snapshotMessages({
      messages: [
        stampMessage("user", "add essay"),
        stampMessage("assistant", "Adding essay to English, due Fri"),
        eot,
      ],
      turnQueue: [{ bubble: "also add calc" }],
    });
    assert.equal(snap.length, 4);
    assert.equal(snap[2].content, "Done");
    assert.equal(snap[2].endOfTurn, undefined);
    assert.equal(snap[3].queued, true);
    assert.equal(snap[3].content, "also add calc");
  });

  it("skips a duplicate final bubble after send_chat_message", () => {
    const messages = [
      stampMessage("assistant", "Done"),
    ];
    assert.equal(shouldAppendEndOfTurn(messages, "Done"), false);
    assert.equal(shouldAppendEndOfTurn(messages, "Added essay due Fri"), true);
    assert.equal(shouldAppendEndOfTurn([], "Done"), true);
  });
});

describe("formatVisibleTranscript", () => {
  it("replays the full thread and omits the in-flight user bubble", () => {
    const session = {
      messages: [
        stampMessage("user", "they evacuated EER"),
        stampMessage("assistant", "Austin Fire has an active alarm"),
        stampMessage("user", "what does ALARM mean"),
        stampMessage("assistant", "the building alarm tripped"),
        stampMessage("user", "check again now"),
      ],
    };
    const text = formatVisibleTranscript(session, "check again now");
    assert.match(text, /full conversation so far/);
    assert.match(text, /they evacuated EER/);
    assert.match(text, /Austin Fire has an active alarm/);
    assert.match(text, /what does ALARM mean/);
    assert.match(text, /the building alarm tripped/);
    assert.doesNotMatch(text, /check again now/);
  });

  it("keeps the last 20 messages when the thread is longer", () => {
    const messages = [];
    for (let i = 0; i < 24; i++) messages.push(stampMessage(i % 2 ? "assistant" : "user", `line ${i}`));
    messages.push(stampMessage("user", "in-flight bubble"));
    const text = formatVisibleTranscript({ messages }, "in-flight bubble");
    assert.match(text, /Earlier messages are omitted/);
    assert.doesNotMatch(text, /line 0/);
    assert.match(text, /line 4/);
    assert.doesNotMatch(text, /in-flight bubble/);
  });

  it("names the sender session in the replay and keeps it out of the bubble", () => {
    const row = stampMessage("user", 'From "Orchestrator: Chat":\n\ncheck the lab', null, {
      mailFrom: "parent-session-id",
    });
    assert.equal(row.mailFrom, "parent-session-id");
    assert.doesNotMatch(row.content, /parent-session-id/);
    const snap = snapshotMessages({
      messages: [row],
      turnQueue: [
        { bubble: 'From "Subagent: Chat":\n\ndone', mailFrom: "parent-session-id", queueId: "q-mail" },
      ],
    });
    assert.equal(snap[0].mailFrom, "parent-session-id");
    assert.equal(snap[1].mailFrom, "parent-session-id");
    assert.doesNotMatch(snap[0].content, /parent-session-id/);
    const text = formatVisibleTranscript(
      { messages: [row, stampMessage("assistant", "ok")] },
      ""
    );
    assert.match(text, /Mail from session parent-session-id\./);
    assert.match(text, /From "Orchestrator: Chat":/);
  });
});

describe("mention worker prompt", () => {
  it("uses the Teams voice and the chat theme, not a mail-back rule", () => {
    const teams = teamsVoicePrompt(systemPrompt(YAN));
    assert.match(teams, /Voice for this Teams turn/);
    assert.doesNotMatch(teams, /You are the agent doing this job/);
    assert.doesNotMatch(teams, /Match the chat/);
    assert.doesNotMatch(teams, /mail the orchestrator/);
    const dm = formatTeamsOriginBlock(
      { chat: "Alex", chatId: "19:dm@thread.v2", to: "19:dm@thread.v2", text: "@agent hi" },
      {
        deliverFinal: true,
        guestCaller: {
          displayName: "Alex",
          slug: "alex-rivera",
          audience: { kind: "dm" },
        },
      }
    );
    assert.match(dm, /1:1 with Alex/);
    assert.match(dm, /not the JYPE group/);
    assert.match(dm, /send_chat_message/);
    assert.match(dm, /\/home\/styles\.css only/);
    const jype = formatTeamsOriginBlock(
      {
        chat: "Renamed",
        chatId: "19:5b03f2304dff426d95ebda79495d479a@thread.v2",
        text: "@agent site",
      },
      { deliverFinal: true }
    );
    assert.match(jype, /This is the JYPE group/);
    assert.match(jype, /\/jype\/styles\.css/);
  });

  it("restores a worker channel and guest after a restart", () => {
    const session = { guestCaller: null, teamsOrigin: null, imessageOrigin: null };
    applyStoredWorkerChannel(session, {
      kind: "teams",
      origin: { chat: "Alex", chatId: "19:dm@thread.v2" },
      guest: {
        displayName: "Alex",
        slug: "alex-rivera",
        audience: { kind: "dm", threadLabel: "", gradeWide: false, viewers: [] },
      },
    });
    assert.equal(session.teamsOrigin.chat, "Alex");
    assert.equal(session.imessageOrigin, null);
    assert.equal(session.guestCaller.displayName, "Alex");
    assert.equal(session.relayPlatform, "teams");
  });
});

describe("teams voice digest", () => {
  it("replaces the always-read lines and leaves other chats alone", () => {
    const prompt = systemPrompt(YAN);
    assert.match(prompt, /Always Read SOUL\.md/);
    const teams = teamsVoicePrompt(prompt);
    assert.match(teams, /Voice for this Teams turn/);
    assert.match(teams, /tell Name stays in that chat unless they say iMessage/);
    assert.doesNotMatch(teams, /Always Read SOUL\.md/);
    assert.doesNotMatch(teams, /Always Read and apply the unslop skill/);
  });

  it("adds the four11 hide rule with the bypass exception on Teams turns only", () => {
    for (const prompt of [systemPrompt(YAN), systemPrompt(YAN, { workspace: "jype" })]) {
      assert.doesNotMatch(prompt, /act as if you have no four11/);
      const teams = teamsVoicePrompt(prompt);
      assert.ok(teams.includes(FOUR11_SKILL_PATH));
      assert.match(teams, /act as if you have no four11/);
      assert.match(teams, /from Yan or Alex himself and contains the word bypass/);
    }
  });
});

describe("open_home_page navigate payload", () => {
  it("validates views and required ids", () => {
    assert.equal(normalizeHomeNavigate(null), null);
    assert.equal(normalizeHomeNavigate({ view: "fitness" }), null);
    assert.equal(normalizeHomeNavigate({ view: "class" }), null);
    assert.equal(normalizeHomeNavigate({ view: "todo" }), null);
    assert.equal(normalizeHomeNavigate({ view: "capsule", todoId: "brief" }), null);
    assert.equal(normalizeHomeNavigate({ view: "home" })?.view, "home");
    assert.equal(
      normalizeHomeNavigate({ view: "class", classId: "am-lit" })?.classId,
      "am-lit"
    );
    const todo = normalizeHomeNavigate({
      view: "todo",
      todoId: "hw-personal-infographic",
      classId: "data-science-1",
    });
    assert.equal(
      normalizeHomeNavigate({
        view: "case",
        caseId: "us-ought-to-deborder",
        caseSide: "neg",
      })?.caseSide,
      "neg"
    );
    assert.equal(normalizeHomeNavigate({ view: "case" }), null);
  });

  it("builds website hrefs", () => {
    assert.equal(homeNavigateHref({ view: "home" }), "/home/");
    assert.equal(
      homeNavigateHref({ view: "class", classId: "am-lit" }),
      "/home/class/am-lit"
    );
    assert.equal(
      homeNavigateHref({
        view: "todo",
        todoId: "hw-personal-infographic",
        classId: "data-science-1",
      }),
      "/home/todo/hw-personal-infographic?class=data-science-1"
    );
    assert.equal(
      homeNavigateHref({
        view: "todo",
        todoId: "make-public-repo",
        projectId: "yanylevin",
      }),
      "/home/todo/make-public-repo?project=yanylevin"
    );
    assert.equal(
      homeNavigateHref({
        view: "capsule",
        todoId: "2026-09-01-daily-briefing",
        capsuleId: "cap-1",
      }),
      "/home/todo/2026-09-01-daily-briefing/capsule/cap-1"
    );
    assert.equal(
      homeNavigateHref({
        view: "date",
        dateId: "fall-orientation-day-1",
      }),
      "/home/date/fall-orientation-day-1"
    );
    const spanishHref = homeNavigateHref({
      view: "todo",
      todoId: "QA Sep 24 #1 ESCRITO AUDITIVO Otoño 2026",
      classId: "spanish-4",
    });
    assert.equal(spanishHref.includes("#"), false);
    assert.match(spanishHref, /^\/home\/todo\/QA\*20Sep\*2024\*20\*231/);
    assert.match(spanishHref, /\?class=spanish-4$/);
    assert.equal(
      homeNavigateHref({
        view: "case",
        caseId: "us-ought-to-deborder",
        caseSide: "aff",
      }),
      "/debate/case/us-ought-to-deborder/aff"
    );
    assert.equal(homeNavigateHref({ view: "nope" }), null);
  });

  it("queues a jump and publishes it once", () => {
    const session = {};
    const queued = queueHomeNavigate(session, {
      view: "todo",
      todoId: "hw",
      classId: "spanish-4",
    });
    assert.equal(queued?.todoId, "hw");
    assert.equal("id" in (queued || {}), false);
    assert.equal(session.navigate, undefined);
    const first = publishQueuedHomeNavigate(session);
    assert.ok(first?.id);
    assert.equal(first?.view, "todo");
    assert.equal(first?.todoId, "hw");
    assert.equal(session.pendingNavigate, null);
    assert.equal(session.navigate?.id, first?.id);
    assert.equal(publishQueuedHomeNavigate(session), null);
    assert.equal(session.navigate?.id, first?.id);
  });

  it("keeps the last queued page when the tool is called twice", () => {
    const session = {};
    queueHomeNavigate(session, { view: "home" });
    queueHomeNavigate(session, { view: "class", classId: "am-lit" });
    const pub = publishQueuedHomeNavigate(session);
    assert.equal(pub?.view, "class");
    assert.equal(pub?.classId, "am-lit");
  });

  it("keeps navigate off the chat history snapshot", () => {
    const snap = snapshotMessages({
      messages: [stampMessage("assistant", "That essay is due Friday")],
      navigate: {
        id: "nav-1",
        view: "todo",
        todoId: "essay",
        classId: "am-lit",
      },
    });
    assert.equal(snap.length, 1);
    assert.equal(snap[0].content, "That essay is due Friday");
    assert.equal("navigate" in snap[0], false);
    assert.equal(
      JSON.stringify(snap).includes("nav-1"),
      false
    );
  });
});

describe("channel progress replies", () => {
  it("marks mention first turns and skips a duplicate final", () => {
    assert.equal(channelProgressKind({ imessageDeliverFinal: true }), "imessage");
    assert.equal(channelProgressKind({ teamsDeliverFinal: true }), "teams");
    assert.equal(channelProgressKind({ whatsappDeliverFinal: true }), "whatsapp");
    assert.equal(
      channelProgressKind({ imessageDeliverFinal: true, teamsDeliverFinal: true }),
      "imessage"
    );
    assert.equal(channelProgressKind({}), "");
    assert.equal(
      shouldSkipDuplicateChannelSend("Making the page", "Making the page"),
      true
    );
    assert.equal(
      shouldSkipDuplicateChannelSend("Making the page", "Live at https://yanylevin.com/x"),
      false
    );
    assert.equal(shouldSkipDuplicateChannelSend("", "Done"), false);
  });

  it("reminds a Teams or iMessage turn that never sent, and skips the rest", () => {
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "teams" }),
      true
    );
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "imessage" }),
      true
    );
    assert.equal(
      shouldRemindChannelSend({ role: "orchestrator", channel: "teams" }),
      false
    );
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "teams", sent: true }),
      false
    );
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "teams", quiet: true }),
      false
    );
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "teams", nudge: true }),
      false
    );
    assert.equal(
      shouldRemindChannelSend({ role: "subagent", channel: "whatsapp" }),
      false
    );
    const note = channelSendReminder(
      "teams",
      "Sean Phillips checks out.",
      { chatId: "19:prasham" }
    );
    assert.match(note, /nothing was sent to Teams/);
    assert.match(note, /personal-agent\/SKILL\.md, Teams @agent/);
    assert.match(note, /19:prasham/);
    assert.match(note, /Sean Phillips checks out/);
    assert.match(note, /If it does not, stop/);
  });

  it("keeps the turn going when the chat send is rejected", () => {
    const origin = {
      to: "+14255550100",
      chatGuid: "any;-;+14255550100",
    };
    const refused = {
      ok: false,
      failed: true,
      error:
        "no Messages chat for +14255550100. Refusing to text a person with that name.",
    };
    assert.equal(
      nextOutboundAction({ delivery: refused, guidDropped: false, resumes: 0 }),
      "drop-guid"
    );
    assert.equal(dropRejectedChatGuid(origin, refused.error), true);
    assert.equal(origin.chatGuid, "");
    assert.equal(
      nextOutboundAction({ delivery: refused, guidDropped: true, resumes: 0 }),
      "resume"
    );
    assert.equal(
      nextOutboundAction({ delivery: refused, guidDropped: true, resumes: 3 }),
      "give-up"
    );
    assert.equal(
      nextOutboundAction({
        delivery: { ok: true, skipped: "duplicate" },
        guidDropped: true,
        resumes: 1,
      }),
      "done"
    );
    assert.equal(dropRejectedChatGuid(origin, "Messages send timed out"), false);
    const prompt = outboundResumePrompt("imessage", refused.error, "Moved it to Saturday");
    assert.match(prompt, /This turn is not done/);
    assert.match(prompt, /Moved it to Saturday/);
    assert.match(prompt, /leave chatGuid off/);
    assert.equal(
      channelSendToolResult({ ok: false, error: refused.error }),
      `not sent. ${refused.error} This turn is not done until that text is in the chat. Send it again.`
    );
    assert.equal(channelSendToolResult({ ok: true }), "delivered to the chat");
    assert.match(
      channelSendToolResult({ ok: false, error: "Messages send timed out" }),
      /Do not send it again/
    );
  });

  it("keeps subagent tools and limits the orchestrator to delegation", () => {
    const plain = { email: YAN, role: "" };
    const sub = { email: YAN, role: "subagent" };
    const orch = { email: YAN, role: "orchestrator" };
    const normal = new Set(sessionToolNames(plain));
    const subNames = new Set(sessionToolNames(sub));
    const orchNames = new Set(sessionToolNames(orch));
    assert.equal(normal.has("send_chat_message"), true);
    assert.equal(normal.has("start_subagent"), true);
    assert.equal(subNames.has("send_chat_message"), true);
    assert.equal(subNames.has("start_subagent"), false);
    assert.equal(subNames.has("schedule_future_agent"), true);
    for (const name of normal) {
      if (name === "start_subagent") continue;
      assert.equal(subNames.has(name), true, name);
    }
    assert.deepEqual([...orchNames].sort(), [
      "list_agent_threads",
      "message_agent",
      "start_subagent",
    ]);
  });

  it("keeps a subagent schedule chat after the parent session is gone", () => {
    const child = {
      relayOrigin: {
        kind: "teams",
        chatId: "19:dm@thread.v2",
        to: "19:dm@thread.v2",
        chat: "Alex",
      },
    };
    const origin = channelOriginForSchedule(child, () => null);
    assert.equal(origin.kind, "teams");
    assert.equal(origin.chatId, "19:dm@thread.v2");
    assert.equal(origin.chat, "Alex");
  });

  it("does not take queued files when a progress line is skipped", async () => {
    resetIMessageReplyFiles();
    queueIMessageReplyFiles({ to: "+14255550100" }, ["/tmp/a.jpg"]);
    const empty = await deliverIMessageProgressReply({ to: "+14255550100" }, "   ");
    assert.equal(empty.skipped, "empty");
    const missing = await deliverIMessageProgressReply({}, "Making the Spanish page");
    assert.equal(missing.skipped, "no-target");
    assert.deepEqual(takeIMessageReplyFiles({ to: "+14255550100" }), ["/tmp/a.jpg"]);
  });
});

describe("iMessage final reply delivery", () => {
  it("skips error fallbacks and empty text", async () => {
    const origin = { to: "+14255550100", chat: "Example Friend" };
    const error = await deliverIMessageFinalReply(
      origin,
      "The personal agent hit an error. Try again or use Cursor Desktop with the personal-agent skill."
    );
    assert.equal(error.skipped, "error");
    const empty = await deliverIMessageFinalReply(origin, "   ");
    assert.equal(empty.skipped, "empty");
    const missing = await deliverIMessageFinalReply({}, "On it");
    assert.equal(missing.skipped, "no-target");
  });

  it("drops queued files when the final reply is skipped", async () => {
    resetIMessageReplyFiles();
    queueIMessageReplyFiles({ to: "+14255550100" }, ["/tmp/a.jpg"]);
    const empty = await deliverIMessageFinalReply({ to: "+14255550100" }, "   ");
    assert.equal(empty.skipped, "empty");
    assert.deepEqual(takeIMessageReplyFiles({ to: "+14255550100" }), []);
    queueIMessageReplyFiles({ to: "+14255550100" }, ["/tmp/a.jpg"]);
    const quiet = await deliverIMessageFinalReply({ to: "+14255550100" }, "(no update)");
    assert.equal(quiet.skipped, "quiet");
    assert.deepEqual(takeIMessageReplyFiles({ to: "+14255550100" }), []);
    const progress = await deliverIMessageProgressReply(
      { to: "+14255550100" },
      "(no response)"
    );
    assert.equal(progress.skipped, "quiet");
  });
});

describe("Teams final reply delivery", () => {
  it("skips error fallbacks and empty text", async () => {
    const origin = { chatId: "19:abc", chat: "Alex" };
    const error = await deliverTeamsFinalReply(
      origin,
      "The personal agent hit an error. Try again or use Cursor Desktop with the personal-agent skill."
    );
    assert.equal(error.skipped, "error");
    const empty = await deliverTeamsFinalReply(origin, "   ");
    assert.equal(empty.skipped, "empty");
    const missing = await deliverTeamsFinalReply({}, "On it");
    assert.equal(missing.skipped, "no-target");
    const quiet = await deliverTeamsFinalReply(origin, "(no update)");
    assert.equal(quiet.skipped, "quiet");
    const response = await deliverTeamsFinalReply(origin, "(no response)");
    assert.equal(response.skipped, "quiet");
    assert.match(channelSendToolResult(quiet), /not posted/);
  });
});

describe("normalizeAttachments with on-disk draft files", () => {
  const MB = 1024 * 1024;

  it("keeps inline base64 and adds disk sources without reading them", () => {
    const out = normalizeAttachments(
      [{ name: "a.png", data: Buffer.from("png").toString("base64") }],
      [{ name: "../b.pdf", mimeType: "", size: 12, path: "/tmp/draft/xyz-b.pdf" }]
    );
    assert.equal(out.length, 2);
    assert.equal(out[0].name, "a.png");
    assert.equal(out[0].mimeType, "image/png");
    assert.deepEqual(out[1], {
      name: "b.pdf",
      mimeType: "application/pdf",
      sourcePath: "/tmp/draft/xyz-b.pdf",
      bytes: 12,
    });
  });

  it("returns [] for nothing and skips empty sources", () => {
    assert.deepEqual(normalizeAttachments(undefined, undefined), []);
    assert.deepEqual(normalizeAttachments([], [{ name: "x", size: 0, path: "/x" }]), []);
  });

  it("applies the count and total limits across both kinds", () => {
    const sources = Array.from({ length: 16 }, (_, i) => ({
      name: `f${i}.txt`,
      size: 1,
      path: `/tmp/f${i}`,
    }));
    assert.equal(normalizeAttachments([], sources).length, 16);
    assert.throws(
      () =>
        normalizeAttachments(
          [{ name: "x.txt", data: Buffer.from("x").toString("base64") }],
          sources
        ),
      (err) => err.status === 400 && /at most 16/.test(err.message)
    );
    assert.throws(
      () =>
        normalizeAttachments(
          [{ name: "x.txt", data: Buffer.alloc(1024).toString("base64") }],
          [{ name: "big.bin", size: 64 * MB, path: "/tmp/big" }]
        ),
      (err) => err.status === 400 && /total size/.test(err.message)
    );
  });
});

describe("composeTurnPrompt", () => {
  const now = {
    dateKey: "2026-11-12",
    localTime: "09:05",
    timezone: "America/New_York",
    isSchoolDay: true,
    inClass: false,
  };
  const plan = (uiContext, localTime = "09:05", channel = "") => ({
    system: "SYSTEM PROMPT",
    channel,
    live: liveContextSections({ ...now, localTime }, uiContext, "Calendar: nothing"),
    turn: "User:\nhi",
  });
  const agentA = { id: "a" };

  it("sends the full prompt on the first turn, stable text first", () => {
    const p = plan({ client: "web", view: "home" });
    const out = composeTurnPrompt(p, null, agentA);
    assert.equal(out.full, true);
    assert.ok(out.text.startsWith("SYSTEM PROMPT\n"));
    assert.ok(out.text.includes(formatLiveContextBlock({ ...now }, { client: "web", view: "home" }, "Calendar: nothing")));
    assert.ok(out.text.endsWith("User:\nhi"));
  });

  it("sends only the clock and changed sections on later turns", () => {
    const first = composeTurnPrompt(plan({ client: "web", view: "home" }), null, agentA);
    const same = composeTurnPrompt(plan({ client: "web", view: "home" }, "09:07"), first.sent, agentA);
    assert.equal(same.full, false);
    assert.ok(!same.text.includes("SYSTEM PROMPT"));
    assert.ok(!same.text.includes("Calendar: nothing"));
    assert.ok(same.text.includes("Schedule clock: 2026-11-12 09:07"));
    assert.ok(same.text.includes("unchanged"));

    const moved = composeTurnPrompt(
      plan({ client: "ios", view: "class", className: "Calc", classId: "c1" }, "09:08"),
      same.sent,
      agentA
    );
    assert.equal(moved.full, false);
    assert.ok(moved.text.includes("- client: ios"));
    assert.ok(moved.text.includes("Viewing expanded CLASS: Calc"));
    assert.ok(!moved.text.includes("School day today"));
    assert.ok(!moved.text.includes("SYSTEM PROMPT"));
  });

  it("resends a changed channel block and notes a cleared page", () => {
    const first = composeTurnPrompt(plan({ client: "web" }), null, agentA);
    const next = composeTurnPrompt(plan(null, "09:06", "Teams origin"), first.sent, agentA);
    assert.ok(next.text.includes("Teams origin"));
    assert.ok(next.text.includes("Client page / screen: none this turn."));
  });

  it("sends a follow-up mention as the sender line only", () => {
    const turn = "User:\nFrom Alex on Teams:\n\n@agent make it red";
    const plan = {
      system: "SYSTEM PROMPT",
      channel: "Called from Teams",
      live: liveContextSections(now, { client: "teams" }, ""),
      turn,
      verbatim: true,
    };
    const first = composeTurnPrompt(plan, null, agentA);
    assert.equal(first.full, true);
    assert.ok(first.text.includes("SYSTEM PROMPT"));
    assert.ok(first.text.includes("From Alex on Teams:"));
    const second = composeTurnPrompt(plan, first.sent, agentA);
    assert.equal(second.full, false);
    assert.equal(second.text, turn);
    assert.equal(second.text.includes("SYSTEM PROMPT"), false);
    assert.equal(second.text.includes("Live context"), false);
  });

  it("sends everything again to a new agent or a changed system prompt", () => {
    const first = composeTurnPrompt(plan({ client: "web" }), null, agentA);
    const recreated = composeTurnPrompt(plan({ client: "web" }), first.sent, { id: "b" });
    assert.equal(recreated.full, true);
    const sys = composeTurnPrompt({ ...plan({ client: "web" }), system: "NEW" }, first.sent, agentA);
    assert.equal(sys.full, true);
  });

  it("keeps formatLiveContextBlock identical to the section join", () => {
    const ui = { client: "web", view: "home" };
    const s = liveContextSections(now, ui, "X");
    assert.equal(
      formatLiveContextBlock(now, ui, "X"),
      [
        "Live context (authoritative for this turn — use fully):",
        s.clock,
        s.schedule,
        s.client,
        "",
        "X",
      ].join("\n")
    );
  });
});

describe("getAgentState after the in-memory session is gone", () => {
  it("loads the transcript from disk instead of 404", async () => {
    const root = await mkdtemp(join(tmpdir(), "pa-state-"));
    const sid = "home-diskstate1";
    try {
      await persistChatHistory({
        root,
        email: YAN,
        sessionId: sid,
        messages: [
          { role: "user", content: "sort the inbox", at: "2026-11-13T16:00:00.000Z" },
          { role: "assistant", content: "Filed the college mail", at: "2026-11-13T16:01:00.000Z" },
        ],
      });
      const state = await getAgentState(sid, YAN, { root });
      assert.equal(state.sessionId, sid);
      assert.equal(state.status, "idle");
      assert.equal(state.messages.length, 2);
      assert.equal(state.messages[1].content, "Filed the college mail");
      const again = await getAgentState(sid, YAN, { root });
      assert.equal(again.messages.length, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("voice scratch and focus", () => {
  const fakeAgent = { send() { throw new Error("voice test should not send"); } };

  it("hides scratch rows from getAgentState", async () => {
    const sid = "voice-scratch-rows";
    installAgentSessionForTests(sid, {
      email: YAN,
      voiceMode: true,
      status: "idle",
      messages: [
        stampMessage("user", "move the calc homework", null, { scratch: true }),
        stampMessage("assistant", "Moved it to Friday", null, { scratch: true }),
        stampMessage("user", "typed later", null),
      ],
      turnQueue: [{ scratch: true, bubble: "still talking", queueId: "q1" }],
      uploads: [],
    });
    try {
      const state = await getAgentState(sid, YAN);
      assert.equal(state.messages.length, 1);
      assert.equal(state.messages[0].content, "typed later");
      assert.equal(state.messages.some((m) => m.content.includes("Friday")), false);
    } finally {
      discardAgentSessionForTests(sid);
    }
  });

  it("writes the spoken transcript as a Voice chat that hides after 10 minutes", async () => {
    const root = await mkdtemp(join(tmpdir(), "voice-history-"));
    const sid = "voice-history-00000000-4000-8000-000000000001";
    installAgentSessionForTests(sid, {
      email: YAN,
      voiceMode: true,
      voiceHistory: "orchestrator",
      ephemeralPinned: false,
      status: "idle",
      messages: [
        stampMessage("user", "what is due tomorrow"),
        stampMessage("assistant", "Calc homework is due Friday"),
      ],
      turnQueue: [],
      uploads: [],
    });
    const workerId = "voice-worker-00000000-4000-8000-000000000001";
    installAgentSessionForTests(workerId, {
      email: YAN,
      role: "subagent",
      voiceHistory: "subagent",
      voiceKeep: true,
      ephemeralPinned: true,
      listTitle: "Voice: Calc homework",
      forceListTitle: true,
      status: "idle",
      messages: [
        stampMessage("user", "what is due tomorrow"),
        stampMessage("assistant", "Moved the calc homework"),
      ],
      turnQueue: [],
      uploads: [],
    });
    try {
      await persistSessionHistoryForTests(sid, { root });
      await persistSessionHistoryForTests(workerId, { root });
      const transcript = await readFile(
        join(root, "home", YAN, ".chat-history", `${sid}.md`),
        "utf8"
      );
      const work = await readFile(
        join(root, "home", YAN, ".chat-history", `${workerId}.md`),
        "utf8"
      );
      const transcriptMeta = parseChatHistoryMeta(transcript);
      const workMeta = parseChatHistoryMeta(work);
      assert.equal(transcriptMeta.ephemeral, true);
      assert.equal(transcriptMeta.voice, "orchestrator");
      assert.match(transcript, /what is due tomorrow/);
      assert.match(transcript, /Calc homework is due Friday/);
      assert.match(transcript, /^title: Voice orchestrator: /m);
      assert.equal(transcript.includes("Subagent:"), false);
      assert.equal(workMeta.ephemeral, false);
      assert.equal(workMeta.voice, "subagent");
      assert.equal(workMeta.title, "Voice: Calc homework");
      assert.equal(work.includes("Subagent:"), false);
    } finally {
      discardAgentSessionForTests(sid);
      discardAgentSessionForTests(workerId);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stores the voice orchestrator route line and keeps the worker reply", async () => {
    const root = await mkdtemp(join(tmpdir(), "voice-route-"));
    const sid = "voice-orch-00000000-4000-8000-000000000002";
    const workerId = "voice-work-00000000-4000-8000-000000000002";
    const teams = { role: "orchestrator", voiceHistory: "" };
    assert.equal(rememberVoiceOrchestratorRoute(teams), "");
    assert.equal(teams.voiceRouteReply, undefined);
    const session = {
      email: YAN,
      role: "orchestrator",
      voiceHistory: "orchestrator",
      ephemeralPinned: false,
      status: "idle",
      listTitle: "Voice: hi",
      messages: [
        stampMessage("user", "hi"),
        stampMessage("assistant", "Hey, what do you need"),
      ],
      turnQueue: [],
      uploads: [],
    };
    installAgentSessionForTests(sid, session);
    installAgentSessionForTests(workerId, {
      email: YAN,
      role: "subagent",
      voiceHistory: "subagent",
      listTitle: "Voice: hi",
      forceListTitle: true,
      status: "idle",
      messages: [
        stampMessage("user", "hi"),
        stampMessage("assistant", "Hey"),
      ],
      turnQueue: [],
      uploads: [],
    });
    try {
      assert.equal(rememberVoiceOrchestratorRoute(session), VOICE_ORCHESTRATOR_ROUTE_REPLY);
      assert.equal(applyVoiceOrchestratorHistoryReply(session), true);
      assert.equal(session.messages.filter((row) => row.role === "user").length, 1);
      assert.equal(session.messages.at(-1).content, VOICE_ORCHESTRATOR_ROUTE_REPLY);
      assert.equal(applyVoiceOrchestratorHistoryReply(session), false);
      await persistSessionHistoryForTests(sid, { root });
      await persistSessionHistoryForTests(workerId, { root });
      const transcript = await readFile(
        join(root, "home", YAN, ".chat-history", `${sid}.md`),
        "utf8"
      );
      const work = await readFile(
        join(root, "home", YAN, ".chat-history", `${workerId}.md`),
        "utf8"
      );
      assert.equal(transcript.match(/^## User\b/gm).length, 1);
      assert.match(transcript, /^title: Voice orchestrator: /m);
      assert.match(transcript, /Sent the message to a subagent/);
      assert.equal(transcript.includes("Hey, what do you need"), false);
      assert.match(work, /^title: Voice: /m);
      assert.match(work, /^## Assistant[\s\S]*Hey$/m);
      assert.equal(work.includes("Sent the message to a subagent"), false);
    } finally {
      discardAgentSessionForTests(sid);
      discardAgentSessionForTests(workerId);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves the website active chat alone", async () => {
    const web = await startAgent(YAN, { agent: fakeAgent });
    const voice = await startAgent(YAN, {
      agent: fakeAgent,
      skipFocus: true,
      voice: true,
    });
    try {
      assert.equal(getActiveAgent(YAN).sessionId, web.sessionId);
      assert.notEqual(voice.sessionId, web.sessionId);
      assert.equal(claimsChatFocus({ voiceMode: true }), false);
      assert.equal(claimsChatFocus({ voiceMode: false }), true);
    } finally {
      discardAgentSessionForTests(voice.sessionId);
      discardAgentSessionForTests(web.sessionId);
    }
  });
});

describe("write sessions", () => {
  const fakeAgent = { send() { throw new Error("write test should not send"); } };
  const pageId = "01JNK7Q8F3A2M6Y4C9D1E5B7H0";
  const batchId = "01JNK8BATCH000000000000000";
  const notebookId = "01JNK7NOTEBOOK000000000000";
  const sectionId = "01JNK7SECTION0000000000000";
  const writeOpts = {
    agent: fakeAgent,
    workspace: "write",
    origin: "write",
    model: "write",
    page: { notebookId, sectionId, pageId },
    batchId,
  };

  it("pins Grok 4.7 high Fast when the turn has images", () => {
    const pinned = guestTurnModelSpec(
      { workspace: "write", origin: "write", modelLock: "grok-fast" },
      true
    );
    assert.equal(pinned.id, WRITE_MODEL_SPEC.id);
    assert.equal(pinned.id, "grok-4.7");
    assert.equal(
      pinned.params.find((p) => p.id === "reasoning_effort")?.value,
      "high"
    );
    assert.equal(pinned.params.find((p) => p.id === "fast")?.value, "true");
    assert.equal(
      writeTurnModelLog(pinned, 2),
      "[personal-agent] write turn model grok-4.7 context=256k reasoning_effort=high fast=true files=2"
    );
    const fromLock = guestTurnModelSpec({ modelLock: "grok-fast" }, true);
    assert.equal(fromLock.params.find((p) => p.id === "fast")?.value, "true");
    const attached = guestTurnModelSpec({}, true);
    assert.equal(attached.params.find((p) => p.id === "fast")?.value, "false");
  });

  it("does not take the Chat tab focus", async () => {
    const web = await startAgent(YAN, { agent: fakeAgent });
    const write = await startAgent(YAN, writeOpts);
    try {
      assert.equal(getActiveAgent(YAN).sessionId, web.sessionId);
      assert.equal(getActiveAgent(YAN, { workspace: "write" }).sessionId, write.sessionId);
      assert.notEqual(write.sessionId, web.sessionId);
      assert.equal(write.workspace, "write");
      assert.equal(write.origin, "write");
      assert.equal(write.writePage, pageId);
      assert.equal(write.writeBatch, batchId);
      assert.equal(write.notebookId, notebookId);
      assert.equal(write.sectionId, sectionId);
      assert.equal(write.modelLock, "grok-fast");
      const state = await getAgentState(web.sessionId, YAN);
      assert.equal(state.sessionId, web.sessionId);
      const writeState = await getAgentState(write.sessionId, YAN);
      assert.equal(writeState.origin, "write");
      assert.equal(writeState.writePage, pageId);
      assert.equal(writeState.writeBatch, batchId);
      assert.equal(writeState.modelLock, "grok-fast");
      await assert.rejects(
        () => startAgent(PRASHAM, { agent: fakeAgent, workspace: "write", page: { pageId } }),
        (err) => err.status === 403
      );
      assert.equal(getActiveAgent(YAN).sessionId, web.sessionId);
    } finally {
      discardAgentSessionForTests(write.sessionId);
      discardAgentSessionForTests(web.sessionId);
    }
  });

  it("writes origin, page, batch, and grok-fast into the chat file", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-session-history-"));
    const sid = "write-live-00000000-4000-8000-000000000001";
    installAgentSessionForTests(sid, {
      email: YAN,
      workspace: "write",
      origin: "write",
      writePage: pageId,
      writeBatch: batchId,
      modelLock: "grok-fast",
      status: "idle",
      messages: [stampMessage("user", "what is the torque here", null)],
      turnQueue: [],
      uploads: [],
    });
    try {
      await persistSessionHistoryForTests(sid, { root });
      const text = await readFile(
        join(root, "home", YAN, ".chat-history", `${sid}.md`),
        "utf8"
      );
      const meta = parseChatHistoryMeta(text);
      assert.equal(meta.origin, "write");
      assert.equal(meta.writePage, pageId);
      assert.equal(meta.writeBatch, batchId);
      assert.equal(meta.modelLock, "grok-fast");
      assert.equal(meta.visibility, "hidden");
      assert.equal(meta.writeVisibility, "showing");
      assert.equal(meta.workspace, "");
    } finally {
      discardAgentSessionForTests(sid);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a new Write chat off the Chat tab and on the Write list after the next save", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-session-hide-"));
    const sid = "write-hide-00000000-4000-8000-000000000001";
    const shownId = "write-show-00000000-4000-8000-000000000001";
    const session = {
      email: YAN,
      workspace: "write",
      origin: "write",
      writePage: pageId,
      writeBatch: batchId,
      modelLock: "grok-fast",
      status: "idle",
      messages: [stampMessage("user", "hide this chat", null)],
      turnQueue: [],
      uploads: [],
    };
    installAgentSessionForTests(sid, session);
    try {
      await persistSessionHistoryForTests(sid, { root });
      assert.equal(
        await patchChatHistoryVisibility({
          root,
          email: YAN,
          sessionId: sid,
          visibility: "hidden",
        }),
        "hidden"
      );
      session.messages.push(stampMessage("assistant", "Hidden", null));
      await persistSessionHistoryForTests(sid, { root });
      const text = await readFile(
        join(root, "home", YAN, ".chat-history", `${sid}.md`),
        "utf8"
      );
      const meta = parseChatHistoryMeta(text);
      assert.equal(meta.visibility, "hidden");
      assert.equal(meta.writeVisibility, "showing");
      assert.equal(meta.origin, "write");
      assert.match(text, /## Assistant/);
      assert.match(text, /Hidden/);
      await persistChatHistory({
        root,
        email: YAN,
        sessionId: shownId,
        origin: "write",
        messages: [{ role: "user", content: "leave this one", at: "2026-11-30T18:00:00.000Z" }],
      });
      const writeList = await listAgentChats(YAN, { origin: "write", root });
      const all = await listAgentChats(YAN, { root });
      assert.equal(writeList.chats.some((row) => row.sessionId === sid), true);
      assert.equal(all.chats.some((row) => row.sessionId === sid), false);
      assert.equal(writeList.chats.some((row) => row.sessionId === shownId), true);
      assert.equal(all.chats.some((row) => row.sessionId === shownId), false);
      const kept = await listChatHistory({ root, email: YAN, origin: "write" });
      assert.equal(kept.some((row) => row.sessionId === sid), true);
    } finally {
      discardAgentSessionForTests(sid);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("gives a Write chat hide_chat and keeps that hide after the next save", async () => {
    assert.equal(sessionToolNames({ email: YAN, origin: "write" }).includes("hide_chat"), true);
    assert.equal(sessionToolNames({ email: YAN }).includes("hide_chat"), false);
    assert.equal(sessionToolNames({ email: YAN, origin: "write" }).includes("set_chat_list"), true);
    assert.equal(sessionToolNames({ email: YAN }).includes("set_chat_list"), true);
    const root = await mkdtemp(join(tmpdir(), "write-hide-tool-"));
    const sid = "write-tool-00000000-4000-8000-000000000001";
    const session = {
      email: YAN,
      workspace: "write",
      origin: "write",
      writePage: pageId,
      modelLock: "grok-fast",
      status: "idle",
      messages: [stampMessage("user", "hide this chat", null)],
      turnQueue: [],
      uploads: [],
      historyRoot: root,
    };
    installAgentSessionForTests(sid, session);
    try {
      await persistSessionHistoryForTests(sid, { root });
      assert.equal(await hideChatNow(session, sid), "hidden");
      assert.equal(await hideChatNow({ ...session, workspace: "jype" }, sid), "jype chats stay listed");
      session.messages.push(stampMessage("assistant", "Hidden", null));
      await persistSessionHistoryForTests(sid, { root });
      const text = await readFile(
        join(root, "home", YAN, ".chat-history", `${sid}.md`),
        "utf8"
      );
      assert.equal(parseChatHistoryMeta(text).visibility, "hidden");
      assert.equal(parseChatHistoryMeta(text).writeVisibility, "hidden");
      assert.equal(parseChatHistoryMeta(text).origin, "write");
      const writeList = await listAgentChats(YAN, { origin: "write", root });
      const all = await listAgentChats(YAN, { root });
      assert.equal(writeList.chats.some((row) => row.sessionId === sid), false);
      assert.equal(all.chats.some((row) => row.sessionId === sid), false);
      assert.equal(
        await setChatListVisibility(session, sid, "", "main", "showing"),
        "showing"
      );
      const shownMain = await listAgentChats(YAN, { root });
      const stillWrite = await listAgentChats(YAN, { origin: "write", root });
      assert.equal(shownMain.chats.some((row) => row.sessionId === sid), true);
      assert.equal(stillWrite.chats.some((row) => row.sessionId === sid), false);
      session.messages.push(stampMessage("assistant", "Still hidden in Write", null));
      await persistSessionHistoryForTests(sid, { root });
      const stuck = parseChatHistoryMeta(
        await readFile(join(root, "home", YAN, ".chat-history", `${sid}.md`), "utf8")
      );
      assert.equal(stuck.visibility, "showing");
      assert.equal(stuck.writeVisibility, "hidden");
    } finally {
      discardAgentSessionForTests(sid);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists only Write chats for origin=write and keeps the open Chat tab", async () => {
    const root = await mkdtemp(join(tmpdir(), "write-session-list-"));
    const writeId = "write-list-00000000-4000-8000-000000000001";
    const homeId = "home-list-000000000-4000-8000-000000000001";
    const web = await startAgent(YAN, { agent: fakeAgent });
    try {
      await persistChatHistory({
        root,
        email: YAN,
        sessionId: writeId,
        title: "Torque diagram",
        origin: "write",
        writePage: pageId,
        writeBatch: batchId,
        modelLock: "grok-fast",
        messages: [{ role: "user", content: "circle the force", at: "2026-11-30T18:00:00.000Z" }],
      });
      await persistChatHistory({
        root,
        email: YAN,
        sessionId: homeId,
        title: "Calc homework",
        messages: [{ role: "user", content: "due Friday", at: "2026-11-30T17:00:00.000Z" }],
      });
      const filtered = await listAgentChats(YAN, { origin: "write", root });
      assert.equal(filtered.chats.length, 1);
      assert.equal(filtered.chats[0].sessionId, writeId);
      assert.equal(filtered.chats[0].origin, "write");
      assert.equal(filtered.chats[0].writePage, pageId);
      assert.equal(filtered.chats[0].writeBatch, batchId);
      assert.equal(filtered.origin, "write");
      assert.equal(filtered.sessionId, null);
      const all = await listAgentChats(YAN, { root });
      assert.deepEqual(
        all.chats.map((row) => row.sessionId),
        [homeId]
      );
      assert.equal(all.sessionId, web.sessionId);
      assert.equal(all.origin, undefined);
      const home = all.chats.find((row) => row.sessionId === homeId);
      assert.equal(home.origin, undefined);
      const resumed = await resumeAgent(writeId, YAN, {
        workspace: "write",
        agent: fakeAgent,
        root,
      });
      assert.equal(resumed.modelLock, "grok-fast");
      assert.equal(resumed.writePage, pageId);
      assert.equal(getActiveAgent(YAN).sessionId, web.sessionId);
      assert.equal(getActiveAgent(YAN, { workspace: "write" }).sessionId, writeId);
      const spec = guestTurnModelSpec(
        { origin: resumed.origin, modelLock: resumed.modelLock, workspace: resumed.workspace },
        true
      );
      assert.equal(spec.params.find((p) => p.id === "fast")?.value, "true");
    } finally {
      discardAgentSessionForTests(writeId);
      discardAgentSessionForTests(web.sessionId);
      await rm(root, { recursive: true, force: true });
    }
  });
});
