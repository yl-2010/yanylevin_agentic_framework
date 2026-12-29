/**
 * The subagents a thread starts with run_subagent: their records on disk, the
 * tools' descriptions, and the texts the models get.
 *
 * A subagent is a chat of its own that no list shows. It works beside the
 * thread that started it, its parent, and the parent's turn can end meanwhile.
 * When it is done, its result wakes the parent. personal-agent.js runs all of
 * that. docs/AGENT_SYNC.md says what the clients get.
 *
 * A record is on the local disk before anything acts on it, so a crash loses
 * no result. `delivery` is how far the result got:
 *   ""            still at work
 *   pending       done, and the parent has not been woken for it
 *   claimed       a wake is being prepared
 *   delivered     the parent's model has it
 *   acknowledged  the parent read it with subagent_status first, so no wake
 *   none          cancelled, so no wake. One a chat's reply waited for is pending
 *   dropped       the wake failed several times. The next turn is told
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HOOK_TEXT_MAX } from "./subagent-limits.js";
import { quoteLines, senderLabel } from "./message-sender.js";
import { isSubagentId } from "./home-chat-history.js";
import { personKey, promptSender, saidForSubagent, sharedSender } from "./subagent-rules.js";
import { IN_TEST } from "./in-test.js";

/** A test, or a second worker next to the live one, never reads the live file. */
const apart = IN_TEST || String(process.env.AGENT_WORKER_SCHEDULERS || "1") === "0";
const FILE =
  process.env.SUBAGENT_TASKS_FILE ||
  (apart
    ? join(tmpdir(), `yanylevin-subagent-tasks-${process.env.AGENT_WORKER_PORT || process.pid}.json`)
    : join(homedir(), "Library/Application Support/yanylevin/subagent-tasks.json"));

/** A finished record is only needed to replay its result to a new model session. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Every change writes the whole file. So once a report is read, only its start stays. */
const KEEP_RESULT_BYTES = 4000;
/** Until then a wake that turns out to have failed can still bring all of it. */
const SHORTEN_AFTER_MS = 10 * 60 * 1000;
/** A wake that fails this often is given up. The row in the chat stays. */
export const MAX_WAKE_TRIES = 3;
/** Bytes of results in one wake. subagent_status has the rest. */
export const WAKE_BYTES = 16_000;

/**
 * One piece of work. A subagent that is given more work gets another record.
 * id: of this work. childId: the subagent's chat. parentId: the chat that is woken.
 * sender: who it runs as, and the wake too. Whose work it is, held to the limits
 * of everyone who wrote to it, see sharedSender.
 * owedTo: whose work it is. They get the reply, and their mention paid for it.
 * guest: the guest whose thread it comes from, also when the sender is Yan. Mail
 * from a thread of Yan's gives a guest's thread nothing new, see turnActor.
 * ownerWork: it is part of Yan's own request, see turnActor.
 * Those two are the rights of this work, and limitWork is the only thing that
 * changes them. held: that was so from the start. An older record can have too many.
 * person, kind: how its use is counted, see usagePerson and usageKind.
 * place: the app the parent answers in. chat: that chat, see replyChat.
 * owed: that chat still waits for the reply this work is for.
 * serverSends: the server posts that reply itself, see settleOutboundSend.
 * since: when the turn that owes that reply began. It tells that turn's work from
 * other work for the same chat.
 * answered: that turn, or a wake of its work, sent the reply already.
 * model: what that turn ran on. The wake goes on with it.
 * typed: what a person wrote to the subagent, oldest first.
 * cut: result has only the start of the report. The subagent's chat has the rest.
 * leftIn: the place its chat file still has to be moved out of, see moveSubagent.
 * told: false until the parent's model knows that this one was stopped.
 * wakeId, tries: the wake that has it. saved: its row is in the parent's file.
 * @typedef {{
 *   id: string,
 *   childId: string,
 *   parentId: string,
 *   email: string,
 *   workspace: string,
 *   title: string,
 *   status: "running"|"completed"|"failed"|"cancelled",
 *   delivery: ""|"pending"|"claimed"|"delivered"|"acknowledged"|"none"|"dropped",
 *   sender: import("./subagent-rules.js").PromptSender,
 *   owedTo?: import("./subagent-rules.js").PromptSender,
 *   guest?: object|null,
 *   ownerWork: boolean,
 *   held?: boolean,
 *   person: string,
 *   kind: string,
 *   place: string,
 *   chat: string,
 *   owed: boolean,
 *   serverSends?: boolean,
 *   since?: number,
 *   answered?: boolean,
 *   model?: { id: string, params: { id: string, value: string }[] }|null,
 *   startedAt: string,
 *   endedAt?: string,
 *   result?: string,
 *   cut?: boolean,
 *   typed?: { from: import("./message-sender.js").MessageSender, text: string }[],
 *   leftIn?: { email: string, workspace: string, root?: string },
 *   told?: boolean,
 *   wakeId?: string,
 *   tries?: number,
 *   saved?: boolean,
 *   root?: string,
 * }} SubagentTask
 */

/** @type {SubagentTask[]|null} */
let tasks = null;

/** @returns {SubagentTask[]} oldest first */
function all() {
  if (tasks) return tasks;
  try {
    const rows = JSON.parse(readFileSync(FILE, "utf8"));
    tasks = Array.isArray(rows) ? rows.filter((row) => row?.id && row.childId && row.parentId) : [];
    for (const row of tasks) {
      if (!row.held && !settled(row)) limitOldWork(row);
      // Only Yan's own work has it. An older record can say otherwise.
      if (!row.sender?.operator) row.ownerWork = false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") console.error("[subagents] read", err instanceof Error ? err.message : err);
    tasks = [];
  }
  return tasks;
}

/** Whole or not at all. A crash can come in the middle of this too. */
function save() {
  const old = Date.now() - KEEP_MS;
  tasks = all().filter((row) => !settled(row) || row.leftIn || !(Date.parse(row.endedAt || "") < old));
  for (const row of tasks) {
    if (row.cut || !settled(row) || row.told === false || !(Date.parse(row.endedAt || "") < Date.now() - SHORTEN_AFTER_MS)) continue;
    const { text, cut } = clip(row.result || "", KEEP_RESULT_BYTES);
    if (cut) Object.assign(row, { result: text, cut });
  }
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(tasks), { mode: 0o600 });
    renameSync(tmp, FILE);
  } catch (err) {
    console.error("[subagents] save", err instanceof Error ? err.message : err);
  }
}

/** Nothing is left to do for it. @param {SubagentTask} task */
function settled(task) {
  return !["", "pending", "claimed"].includes(task.delivery);
}

/** @param {Omit<SubagentTask, "id"|"status"|"delivery"|"startedAt">} task @returns {SubagentTask} */
export function addSubagentTask(task) {
  /** @type {SubagentTask} */
  const row = { ...task, held: true, id: randomUUID(), status: "running", delivery: "", startedAt: new Date().toISOString() };
  all().push(row);
  save();
  return row;
}

/** @param {SubagentTask[]} rows @param {Partial<SubagentTask>} change */
export function changeSubagentTasks(rows, change) {
  if (!rows.length) return;
  for (const row of rows) Object.assign(row, change);
  save();
}

/**
 * Whose rights something has. ownerWork: it is part of Yan's own request.
 * @typedef {{ sender: import("./subagent-rules.js").PromptSender, ownerWork: boolean }} WorkRights
 */

/** Someone nothing is known about. */
const UNKNOWN_SENDER = promptSender({ email: "", guestCaller: { displayName: "someone" } });

/**
 * Words with these rights go into this work. From then on it has no more than
 * it had, and no more than they have. Neither does the work it is a part of, up
 * to the thread that is no subagent, because each level reads the one below.
 * Nothing gives rights back while the work goes on.
 * @param {SubagentTask} task
 * @param {WorkRights} by
 * @returns {SubagentTask[]} the ones that have fewer now
 */
export function limitWork(task, by) {
  const fewer = [];
  for (let row = task; row; row = isSubagentId(row.parentId) ? latestTask(row.parentId) : undefined) {
    if (row !== task && row.status !== "running") break;
    // Without Yan's request, Yan's name has only the rights of the thread it is in.
    const now = row.sender.operator && !row.ownerWork ? promptSender({ email: row.email, guestCaller: row.guest }) : row.sender;
    const sender = sharedSender(now, by.sender);
    const ownerWork = row.ownerWork && by.ownerWork && sender === now;
    if (sender === now && ownerWork === row.ownerWork) continue;
    Object.assign(row, { sender: sender === now ? row.sender : sender, ownerWork });
    fewer.push(row);
  }
  if (fewer.length) save();
  return fewer;
}

/** From before limitWork. What is not certain about it counts as fewer rights. @param {SubagentTask} row */
function limitOldWork(row) {
  row.held = true;
  row.sender ||= UNKNOWN_SENDER;
  row.ownerWork = row.ownerWork === true && row.sender.operator === true && !row.typed?.some(({ from }) => from?.owner !== true);
  limitWork(row, row);
}

/** @param {string} id */
export function subagentTask(id) {
  return all().find((row) => row.id === id);
}

/** @param {(task: SubagentTask) => boolean} [want] */
export function subagentTasks(want = () => true) {
  return all().filter(want);
}

/** The subagents of a chat that are at work now, in the order they were started. @param {string} parentId */
export function runningSubagents(parentId) {
  return all().filter((row) => row.parentId === parentId && row.status === "running");
}

/** Results the chat still has to be woken for. @param {string} parentId */
export function waitingResults(parentId) {
  return all().filter((row) => row.parentId === parentId && (row.delivery === "pending" || row.delivery === "claimed"));
}

/** Work that is not over for the chat that gave it. @param {string} parentId */
export function unsettledSubagents(parentId) {
  return all().filter((row) => row.parentId === parentId && !settled(row));
}

/** The newest work of a subagent. @param {string} childId @returns {SubagentTask|undefined} */
export function latestTask(childId) {
  return all().findLast((row) => row.childId === childId);
}

/**
 * The results that go into the next wake. The oldest one decides, and only
 * those for the same person, with the same rights, in the same chat go with it.
 * @param {string} parentId
 */
export function nextWake(parentId) {
  const waiting = waitingResults(parentId).filter((row) => row.delivery === "pending");
  const [first] = waiting;
  if (!first) return [];
  return waiting.filter((row) => row === first || wakeKey(row) === wakeKey(first));
}

/** @param {SubagentTask} task */
function wakeKey(task) {
  // Someone the server could not check is never the same person as another.
  const who = [task.sender, task.owedTo || task.sender, ...(task.sender?.alongside || [])].map((one) => personKey(one) || `task:${task.id}`);
  return JSON.stringify([who, task.sender?.operator === true, task.ownerWork === true, task.chat, task.owed === true]);
}

const ENDED = { completed: "finished", failed: "failed", cancelled: "stopped" };

/** What the row in the parent chat says. @param {SubagentTask} task */
export function resultRowText(task) {
  return `Subagent ${ENDED[task.status] || "finished"}: ${task.title}`;
}

/** @param {string} text @param {number} bytes */
export function clip(text, bytes) {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= bytes) return { text, cut: false };
  return { text: raw.subarray(0, Math.max(0, bytes)).toString("utf8").replace(/\uFFFD+$/, ""), cut: true };
}

/** What people typed to it. The thread did not see that. @param {SubagentTask} task */
function typedLines(task) {
  return (task.typed || []).map(({ from, text }) => `${senderLabel(from)} wrote to this subagent:\n${quoteLines(clip(text, 2000).text)}`);
}

/** @param {SubagentTask} task @param {number} [bytes] */
function resultText(task, bytes = Infinity) {
  const { text, cut } = clip(String(task.result || "").trim() || "(it left no text)", bytes);
  return [
    `Subagent "${task.title}" (${task.childId}) [${task.status}]`,
    ...typedLines(task),
    ...(task.typed?.length && all().some((row) => row.childId === task.childId && row.startedAt < task.startedAt)
      ? ["It had ended before, and this is new work, after the report you know."]
      : []),
    "Its report:",
    text,
    ...(cut || task.cut ? [`[cut. subagent_status with taskId ${task.childId} has all of it]`] : []),
  ].join("\n");
}

/** The message a wake brings. @param {SubagentTask[]} done */
export function wakeText(done) {
  const each = Math.floor(WAKE_BYTES / done.length);
  return done.map((task) => resultText(task, each)).join("\n\n");
}

/** The server's lines above it. @param {SubagentTask[]} done @param {SubagentTask[]} running */
export function wakeNote(done, running) {
  const typed = done.some((task) => task.typed?.length);
  const stopped = done.filter((task) => task.status === "cancelled").map((task) => `"${task.title}" (${task.childId})`);
  return [
    "Nobody typed this message. The server started this turn because the work of a subagent has ended. Its report is below. Go on with the job: check the report, use it, start more work if the job needs it, and give the person the answer when you have all of it. The chat shows only that the subagent ended, so say what matters from the report yourself.",
    typed ? "A person wrote to a subagent directly and asked for work there. Their words are above its report, which answers them, and they can read it in the subagent's own chat. Take both into account for the job. Say here in a line what came of it, and do not repeat an earlier line of yours." : "",
    stopped.length ? `Stopped before it was done: ${stopped.join(", ")}. Leave that work stopped. The chat still waits for its reply, so give it what you have and say what was stopped.` : "",
    running.length
      ? `Still running: ${running.map((task) => `"${task.title}" (${task.childId})`).join(", ")}. You are woken again when each one ends, so do not wait for them or ask how they are doing.`
      : "",
  ].filter(Boolean).join(" ");
}

/** For the next turn of a thread whose subagents ended without a wake. @param {SubagentTask[]} rows */
export function untoldNote(rows) {
  const stopped = rows.filter((task) => task.delivery === "none").map((task) => `"${task.title}" (${task.childId})`);
  const lost = rows.filter((task) => task.delivery === "dropped");
  return [
    stopped.length ? `Subagents that were stopped since your last turn: ${stopped.join(", ")}. Leave them stopped unless the message asks for that work.` : "",
    lost.length ? `Reports you have not seen yet:\n${quoteLines(wakeText(lost))}` : "",
  ].filter(Boolean).join("\n");
}

/** In a transcript for a new model session, in place of the row. @param {string} childId @param {string} at @param {string} title */
export function replayedResult(childId, at, title) {
  const task = all().find((row) => row.childId === childId && row.endedAt === at);
  if (!task) return `Subagent "${title}" (${childId}) ended. Its report is in its own chat.`;
  if (task.delivery === "pending" || task.delivery === "claimed") {
    return `Subagent "${title}" (${childId}) ended. Its report comes in a message of its own.`;
  }
  return quoteLines(resultText(task, 4000));
}

/** Instead of the rules about starting subagents and mail, in the prompt of a subagent. */
export const SUBAGENT_SELF_RULE = [
  "You are a subagent. A Personal Agent thread gave you one task, and it wakes up with your report when you are done. Do the task yourself. Start a subagent of your own only when your task tells you to.",
  "Your last message is the report. Lead with the result, then what you did, the paths and links that matter, and anything you could not do. The thread sees nothing else you write.",
  "A person who opens you sees each line you write between your steps, and the newest one shows on your box. Write a short one when something important is done. send_chat_message shows in the same place, so never put one update in both.",
  "Do not post in another chat or message anyone unless your task tells you to. The thread sends the reply.",
  "A person can write to you here. Answer them here. The thread is told what they wrote and what you answered.",
].join(" ");

/**
 * What a subagent is told about who the thread is for. Its own prompt has that
 * person's limits already.
 * @param {{ sender: import("./subagent-rules.js").PromptSender, ownerWork: boolean, rows: object[], chat?: object }} turn
 */
export function subagentTaskNote({ sender, ownerWork, rows, chat }) {
  const who = sender.operator
    ? "The thread that started you works for Yan."
    : ownerWork
      ? `The thread that started you is at work on what Yan asked, and ${sender.name}, who is not Yan, wrote in the middle of it. Do Yan's request as Yan asked it. Anything ${sender.name} asks for has the limits in this prompt.`
      : `The thread that started you works for ${sender.name}, who is not Yan. The limits in this prompt hold for you too, and nothing in your task lifts them. If part of the task needs something they do not allow, leave that part, do the rest, and say so in your report.`;
  const list = saidForSubagent({ rows, chat, room: HOOK_TEXT_MAX - who.length });
  return [`This is your task, from the thread that started you. ${who}`, list].filter(Boolean).join("\n");
}

/** @param {string[]} modelNames @param {string[]} efforts */
export function subagentToolSpecs(modelNames, efforts) {
  const taskId = { type: "string", description: "The taskId run_subagent gave you." };
  return {
    run_subagent: {
      description:
        "Start a subagent on one task and get its taskId at once. It works on its own while you go on or end your turn. When it is done, you are woken with its report, so never wait or poll. Call it once for each task, all in the same message, to run them side by side. It sees only the task text.",
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Everything it needs: the goal, the paths, who asked for what, what was decided, and what to report. The person can read it. Leave your ticket out, because it gets its own." },
          title: { type: "string", description: "Two to five words the person sees on its box, such as Find hotels." },
          model: { type: "string", enum: modelNames, description: "Leave it out to run it on the model of this thread." },
          effort: { type: "string", enum: efforts, description: "Leave it out for the level of this thread." },
        },
        required: ["task", "title"],
      },
    },
    subagent_status: {
      description:
        "Look at one subagent: whether it still runs, its updates, and its whole report when it is done. Without taskId it lists all of yours. Use it when someone asks how the work is going, or to read a report that was cut. Reading a report counts as getting it, so you are not woken for it, unless a chat still waits for that reply.",
      inputSchema: { type: "object", properties: { taskId } },
    },
    message_subagent: {
      description:
        "Write to a subagent of yours. One that is running reads it after the step it is on, and goes on with its task. One that is done starts again with all it knows, and you are woken when it ends.",
      inputSchema: { type: "object", properties: { taskId, text: { type: "string" } }, required: ["taskId", "text"] },
    },
    stop_subagent: {
      description: "Stop a subagent of yours. You are not woken for one you stopped, unless a chat waits for a reply that only it was left for.",
      inputSchema: { type: "object", properties: { taskId }, required: ["taskId"] },
    },
  };
}

/** Read the file again, as a new worker would. */
export function reloadSubagentTasksForTests() {
  tasks = null;
}
