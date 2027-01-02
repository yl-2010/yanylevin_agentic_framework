/**
 * /home chatbot — same orb→pill→panel visuals as main site.
 * Agent calls go to Mac via YanMacApi (api.yanylevin.com), never /api/chat.
 * The circle always opens the history panel. A thread opens only when a row
 * is picked or a message is sent. Runs continue on the Mac after the panel
 * closes. New chat does not stop the previous thread.
 * Drag-and-drop files onto the composer or an open thread (paste images too).
 * Attachments work on later turns, not only the first.
 */
(() => {
  const root = document.getElementById("home-chat");
  if (!root) return;
  const API = String(window.YL_HOME?.apiPrefix || "/api/home").replace(
    /\/+$/,
    ""
  ) || "/api/home";

  const historyCol = root.querySelector(".yan-chat-column--history");
  const threadCol = root.querySelector(".yan-chat-column--thread");
  if (!historyCol || !threadCol) return;

  /**
   * @param {Element} column
   * @param {"history"|"thread"} role
   */
  function bindComposer(column, role) {
    const pill = column.querySelector(".yan-chat-pill");
    const panel = column.querySelector(".yan-chat-panel");
    const form = column.querySelector(".yan-chat-form");
    const input = column.querySelector(".yan-chat-input");
    // Holds the model selector and moves with the panel.
    const frame = document.createElement("div");
    frame.className = "yan-model-frame";
    panel.after(frame);
    window.lgRideAlong?.(panel, frame);
    return {
      role,
      column,
      pill,
      panel,
      frame,
      form,
      input,
      sendBtn: form?.querySelector(".yan-chat-send") || null,
      /** @type {PendingFile[]} */
      pendingFiles: [],
      /** @type {HTMLElement|null} */
      chipsEl: null,
      lastPillH: 0,
      /** Server draft this composer saves into. Null until the first edit. */
      /** @type {string|null} */
      draftId: null,
      /** @type {string|null} */
      draftSessionId: null,
      draftUpdated: "",
      /** Local text edits not yet sent to the server. */
      dirty: false,
      saveTimer: 0,
      /** Date.now() of the last server ack, so an older GET cannot clear it. */
      draftTouchedAt: 0,
      /** True after a keystroke or file add. Draft sync must not treat that as a refill. */
      userEdited: false,
    };
  }

  /**
   * @typedef {{ id: string, file: File|null, name: string, mimeType: string, size: number,
   *   serverId: string, uploading: boolean, removed?: boolean, localOnly?: boolean,
   *   upload?: Promise<void> }} PendingFile
   */

  const historyComposer = bindComposer(historyCol, "history");
  const threadComposer = bindComposer(threadCol, "thread");
  const composers = [historyComposer, threadComposer];
  const messagesEl = threadCol.querySelector(".yan-chat-messages");
  const historyEl = historyCol.querySelector(".yan-chat-history");
  const launcher = historyCol.querySelector(".yan-chat-launcher");
  const closeAllBtns = root.querySelectorAll("[data-home-chat-close-all]");
  const closeThreadBtns = root.querySelectorAll("[data-home-chat-close-thread]");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** @type {string|null} */
  let sessionId = null;
  let starting = false;
  /** The open chat has work going on: its main agent, or any subagent under it. */
  let sending = false;
  /** The open chat's main agent is working. A message sent now waits in the queue. */
  let mainBusy = false;
  const NO_SUBS = Object.freeze([]);
  /** Subagents of the open chat that are still working, in launch order. */
  /** @type {SubagentRow[]} */
  let openSubagents = NO_SUBS;
  /** @type {{ role: string, content: string, queued?: boolean, queueId?: string, widgets?: object[] }[]} */
  let messages = [];
  /** @type {{ pointerId: number, index: number, content: string, queueId: string, startX: number, startY: number, armed: boolean, timer: ReturnType<typeof setTimeout>|null }|null} */
  let queueHold = null;
  /** @type {{ index: number, content: string }|null} */
  let pendingQueueInterrupt = null;
  let promotingQueueId = "";
  /** @type {ReturnType<typeof setInterval>|null} */
  let pollTimer = null;
  let preferPanel = false;
  let showingHistory = false;
  /** Thread column is visible only after a row click or a send. */
  let showThread = false;
  /** Bumped when the visible thread changes so in-flight polls/resumes cannot paint an older chat. */
  let viewGen = 0;
  let historyFetchGen = 0;
  let historyStructureKey = "";
  /** Row under pointerdown, kept in case the list rebuilds before click. */
  /** @type {{ sid: string, draftId: string, pending: boolean }|null} */
  let historyPointerRow = null;
  /**
   * Boot may adopt the server's active chat. After the first send or row pick
   * it may not: GET /agent/active still names the previous chat while a new
   * one is starting, and adopting it painted the old thread under the send.
   */
  let bootResumeDone = false;
  /** Sends with no session yet that are waiting on POST /agent/start. */
  let freshSendsInFlight = 0;
  /** Bumped when a POST/resume applies server state, so an older poll cannot paint over it. */
  let stateEpoch = 0;
  /** @type {Promise<void>|null} */
  let pollInflight = null;
  let pollAgain = false;
  /** @type {Promise<void>|null} */
  let chatsInflight = null;
  let chatsAgain = false;
  /**
   * The server's copy of each chat opened here, apart from bubbles this page
   * drew itself. Switching rows paints from it at once, and `rev` tells the
   * server which copy it is, so the answer holds only what changed.
   * @type {Map<string, ChatCopy>}
   */
  const chatCopies = new Map();
  const CHAT_COPIES_MAX = 24;
  let flightToken = 0;
  let flightBusy = false;
  let glassPending = false;

  const MAX_FILES = 16;
  /** Match server MAX_ATTACHMENT_BYTES / MAX_TOTAL_ATTACHMENT_BYTES. */
  const MAX_FILE_BYTES = 64 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const MAX_QUEUED = 8;
  const POLL_MS = 2000;
  /**
   * While the live stream is up it says when something changed, so the polls
   * only back it up. Events can still be lost behind the stream, so this is
   * also the longest a finished run can keep its orb.
   */
  const SAFE_POLL_MS = 15_000;
  /**
   * While the open chat runs, for a finish whose event was lost. Every event
   * puts it off, and it costs about 100 bytes.
   */
  const RUN_POLL_MS = 10_000;
  /**
   * A sync stream carries the changes themselves. This read finds a reply that
   * landed after its turn, and costs about 100 bytes.
   */
  const SYNC_POLL_MS = 50_000;
  /** List refresh while no stream is up. */
  const LIST_NO_STREAM_MS = 30_000;
  /** List refresh for events that rarely change the list. At most one per window. */
  const LIST_SOON_MS = 10_000;
  /** A transcript save this soon after an agent event is that event's own save. */
  const AGENT_SAVE_ECHO_MS = 2000;
  const OWN_DRAFT_ECHO_MS = 4000;
  let lastStateAt = 0;
  let lastListAt = 0;
  let lastAgentEventAt = 0;
  /** Last event per chat, so a list request that started before it cannot undo it. */
  /** @type {Map<string, { at: number, status: string }>} */
  const agentEvents = new Map();
  /** Draft ids this tab just wrote. Their events say nothing new. */
  /** @type {Map<string, number>} */
  const ownDraftWrites = new Map();
  /** The list changed while its panel was hidden. Painted when it shows. */
  let historyDirty = false;

  /** The page's event stream, from home/app.js or openOwnStream. Unknown counts as down, so polls stay fast. */
  function streamHealthy() {
    try {
      return window.__homeStreamHealthy?.() === true;
    } catch {
      return false;
    }
  }

  /*
   * Chat sync. docs/AGENT_SYNC.md is the contract.
   *
   * @typedef {{ sessionId: string, title: string, lastUpdate: string }} SubagentRow
   * @typedef {{ sessionId: string, title: string, status: string }} SubagentResult
   * @typedef {{ rev: string, rows: object[], status: string, workingLabel: string, mainBusy: boolean,
   *   subagents: SubagentRow[], parent: { sessionId: string, title: string }|null, title: string }} ChatCopy
   *   parent: set for a subagent's own thread, and title is that subagent's
   * @typedef {{ cursor: string, rows: Map<string, object>, drafts: object[] }} ListCopy
   */
  // sync-core-start: server/web-chat-sync.test.js runs this block on its own.
  const syncCore = (() => {
    /** A rev and a cursor both start with `<epoch>.<number>`. */
    const parse = (raw) => {
      const m = /^([a-z0-9]+)\.(\d+)/i.exec(String(raw || ""));
      return m ? { epoch: m[1], n: Number(m[2]) } : null;
    };
    const sameEpoch = (a, b) => {
      const x = parse(a);
      const y = parse(b);
      return Boolean(x && y && x.epoch === y.epoch);
    };
    /** True when `a` is a later state than `b` of the same epoch. */
    const newer = (a, b) => sameEpoch(a, b) && parse(a).n > parse(b).n;
    const atOrPast = (a, b) => sameEpoch(a, b) && parse(a).n >= parse(b).n;
    /** An older server has no `main`, and shows one box for all the work. */
    const mainRunning = (data) => String(data.main?.status || data.status || "") === "running";

    return {
      sameEpoch,
      newer,
      mainRunning,
      /**
       * @param {ChatCopy|undefined} copy what is held now
       * @param {any} data a reply or a `chat` event with messages
       * @param {string} sentRev the rev that was asked with
       * @returns {ChatCopy|null} null: this answer does not fit the copy, so read all of it
       */
      mergeChat(copy, data, sentRev) {
        if (data.unchanged) return copy || null;
        if (!Array.isArray(data.messages)) return null;
        const rev = String(data.rev || "");
        // An event already brought something later than this answer.
        if (copy && newer(copy.rev, rev)) return copy;
        const keep = Number(data.keep) || 0;
        if (keep > 0) {
          if (!copy || copy.rows.length < keep) return null;
          if (copy.rev !== sentRev && !sameEpoch(sentRev, rev)) return null;
        }
        return {
          rev,
          rows: keep > 0 ? copy.rows.slice(0, keep).concat(data.messages) : data.messages,
          status: String(data.status || "idle"),
          workingLabel: String(data.main?.workingLabel || data.workingLabel || ""),
          mainBusy: mainRunning(data),
          subagents: (Array.isArray(data.subagents) ? data.subagents : [])
            .filter((row) => row?.sessionId)
            .map((row) => ({
              sessionId: String(row.sessionId),
              title: String(row.title || "Subagent"),
              lastUpdate: String(row.lastUpdate || ""),
            })),
          // Whose subagent a thread is never changes, so an answer may leave it out.
          parent: data.parent?.sessionId
            ? { sessionId: String(data.parent.sessionId), title: String(data.parent.title || "") }
            : copy?.parent || null,
          title: String(data.subagent?.title || copy?.title || ""),
        };
      },
      /** @returns {"ignore"|"read"|"apply"} */
      chatEventStep(copy, event) {
        if (!copy) return "ignore";
        if (!event.rev) return "read";
        if (atOrPast(copy.rev, event.rev)) return "ignore";
        if (!Array.isArray(event.messages)) return "read";
        if (!event.keep || atOrPast(copy.rev, event.base)) return "apply";
        return "read";
      },
      /**
       * @param {ListCopy} list changed in place
       * @returns {boolean} false: older than what is held
       */
      mergeList(list, data) {
        const cursor = String(data.cursor || "");
        if (cursor && newer(list.cursor, cursor)) return false;
        const rows = Array.isArray(data.chats) ? data.chats : [];
        if (!cursor || data.snapshot !== false) {
          list.rows = new Map();
          list.drafts = [];
        } else if (!sameEpoch(list.cursor, cursor)) return false;
        for (const row of rows) if (row?.sessionId) list.rows.set(String(row.sessionId), row);
        for (const sid of Array.isArray(data.removed) ? data.removed : []) list.rows.delete(String(sid));
        if (Array.isArray(data.drafts)) list.drafts = data.drafts;
        list.cursor = cursor;
        return true;
      },
      /** @returns {"ignore"|"read"|"apply"} */
      listEventStep(list, event) {
        if (atOrPast(list.cursor, event.cursor)) return "ignore";
        if (event.reload || !atOrPast(list.cursor, event.base)) return "read";
        return "apply";
      },
    };
  })();
  // sync-core-end

  /** @type {ListCopy} */
  const listCopy = { cursor: "", rows: new Map(), drafts: [] };
  /** The list came from this device and the server has not confirmed it yet. */
  let listIsSaved = false;
  /** Chats read here lately, so a row from just before the read mark is not unread again. */
  /** @type {Map<string, number>} */
  const readMarks = new Map();
  const READ_MARK_MS = 10_000;
  /** Changes that arrived for a chat while its first read was still on the way. */
  /** @type {Map<string, string>} */
  const missedRevs = new Map();
  /** The worker answers with revisions. Null until it has answered once. */
  /** @type {boolean|null} */
  let workerSyncs = null;
  /** The current stream said it sends `chat` and `chats`. */
  let streamSyncs = false;
  /** The page passes stream events on, so `ready` follows every connect. */
  let streamForwards = false;
  /** Connects so far. A read that began before the last one may have missed an event. */
  let streamReadies = 0;

  /** Changes arrive by themselves, so nothing needs to be asked for. */
  function syncLive() {
    return streamSyncs && workerSyncs !== false && streamHealthy();
  }

  function revOf(sid) {
    return chatCopies.get(sid)?.rev || "";
  }

  /** @param {string} sid @param {ChatCopy} copy */
  function keepCopy(sid, copy) {
    const had = chatCopies.get(sid);
    chatCopies.delete(sid);
    chatCopies.set(sid, copy);
    for (const key of chatCopies.keys()) {
      if (chatCopies.size <= CHAT_COPIES_MAX) break;
      if (key !== sessionId && key !== sid) chatCopies.delete(key);
    }
    if (!had || had.rows !== copy.rows || had.rev !== copy.rev) saveCopySoon(sid);
  }

  /** Who started a subagent opened here, until its own copy says so. */
  /** @type {Map<string, string>} */
  const openedFrom = new Map();

  /** The chat a subagent works for. Empty for any other chat. */
  function parentOf(sid) {
    return (sid && (chatCopies.get(sid)?.parent?.sessionId || openedFrom.get(sid))) || "";
  }

  /** The listed chat at the top. A subagent can have subagents of its own. */
  function rootOf(sid) {
    let id = sid;
    const seen = new Set();
    for (let up = parentOf(id); up && !seen.has(up); up = parentOf(id)) {
      seen.add(up);
      id = up;
    }
    return id;
  }

  function dropCopy(sid) {
    chatCopies.delete(sid);
    missedRevs.delete(sid);
    forgetSavedCopy(sid);
  }

  /**
   * Take a reply about one chat into its copy.
   * @param {string} sid
   * @param {any} data
   * @param {string} sentRev
   * @returns {boolean} false when it did not fit and the chat has to be read again
   */
  function takeChatReply(sid, data, sentRev) {
    noteWorkerSync(Boolean(data.rev));
    const copy = syncCore.mergeChat(chatCopies.get(sid), data, sentRev);
    if (!copy) {
      chatCopies.delete(sid);
      return false;
    }
    keepCopy(sid, copy);
    return true;
  }

  /** An event came in while this chat had no copy, and its reply was made before it. */
  function readMissed(sid) {
    const rev = missedRevs.get(sid);
    if (rev == null) return;
    missedRevs.delete(sid);
    const had = revOf(sid);
    if (rev && syncCore.sameEpoch(had, rev) && !syncCore.newer(rev, had)) return;
    if (sid === sessionId) pollState().catch(() => {});
  }

  /**
   * A new API can sit in front of a worker that still runs the older code. A
   * sync stream has no chat events then, so go back to the older stream until
   * the worker answers with revisions.
   */
  function noteWorkerSync(on) {
    if (workerSyncs === on) return;
    workerSyncs = on;
    if (streamForwards && streamSyncs !== on) window.__homeStreamRestart?.();
  }

  /** Paint the open chat from its copy. */
  function showCopy() {
    const copy = sessionId ? chatCopies.get(sessionId) : null;
    if (!copy) return;
    settleLostSend(copy.rows);
    applyServerMessages(copy.rows);
    syncBack();
    const wasMain = mainBusy;
    if (copy.status === "running") {
      setBusy(true, copy.mainBusy, copy.subagents);
      if (mainBusy) setBusyLabel(copy.workingLabel);
    } else {
      setBusy(false);
      if (messages.length) preferPanel = true;
    }
    // The turn may have edited todos. An idle read on its own changed nothing.
    if (wasMain && !mainBusy) window.__homeRefresh?.();
  }

  /** Chats whose main agent the live events last said was working. */
  /** @type {Set<string>} */
  const mainAtWork = new Set();

  function onChatEvent(event) {
    const sid = String(event.sessionId || "");
    if (!sid) return;
    if (event.navigate) {
      try {
        window.__homeNavigate?.(event.navigate);
      } catch {
        /* ignore */
      }
    }
    // `ended` waits for the subagents too. The page data can be new after each turn.
    const turnOver = mainAtWork.has(sid) && !syncCore.mainRunning(event);
    if (syncCore.mainRunning(event)) mainAtWork.add(sid);
    else mainAtWork.delete(sid);
    if (event.ended || turnOver) window.__homeRefresh?.();
    const open = sid === sessionId;
    const seen = document.visibilityState !== "hidden";
    const had = chatCopies.get(sid);
    const step = syncCore.chatEventStep(had, event);
    if (!had) {
      missedRevs.delete(sid);
      missedRevs.set(sid, String(event.rev || ""));
      if (missedRevs.size > 50) missedRevs.delete(missedRevs.keys().next().value);
    }
    if (step === "ignore") return;
    // A hidden tab reads once when it comes back.
    if (step === "read") {
      if (open && seen) pollState().catch(() => {});
      return;
    }
    const copy = syncCore.mergeChat(had, event, had.rev);
    if (!copy) {
      if (open && seen) pollState().catch(() => {});
      return;
    }
    keepCopy(sid, copy);
    // Nobody saw a reply that landed in a hidden tab, so it must not be marked read.
    if (!open || !seen) return;
    lastStateAt = Date.now();
    showCopy();
  }

  function onListEvent(event) {
    if (event.origin) return;
    if (String(event.workspace || "") !== (API === "/api/jype" ? "jype" : "")) return;
    const step = syncCore.listEventStep(listCopy, event);
    if (step === "ignore") return;
    if (step === "read" || !syncCore.mergeList(listCopy, event)) {
      refreshChats().catch(() => {});
      return;
    }
    applyListCopy(Date.now() - OWN_DRAFT_ECHO_MS);
  }

  /** Read what may have been missed. Small, because both reads name the copy held here. */
  function catchUp() {
    // A hidden tab still needs the list, for its tab icon.
    if (sessionId && document.visibilityState !== "hidden") pollState().catch(() => {});
    if (historyLoaded || chatsInflight) refreshChats().catch(() => {});
  }

  /** home/app.js or openOwnStream hands every event of the stream to this. */
  window.__homeChatSync = {
    /** Which stream to open. */
    wanted: () => workerSyncs !== false,
    /** @param {string} name @param {any} data */
    event(name, data) {
      if (!data || typeof data !== "object") return;
      if (name === "ready") {
        streamForwards = true;
        streamSyncs = data.sync === 1;
        streamReadies += 1;
        // What an older stream last said would outlive the turn it was about.
        if (streamSyncs) agentEvents.clear();
        catchUp();
      } else if (!streamSyncs) {
        /* older stream: only `change`, which comes through __homeChatRefresh */
      } else if (name === "chat") onChatEvent(data);
      else if (name === "chats") onListEvent(data);
      else if (name === "resync") catchUp();
    },
    signedOut() {
      signedOut = true;
      syncTabIcon();
    },
  };

  let ownStream = false;
  /**
   * A page without home/app.js has no event stream, so the chat opens one. It
   * asks for no file events, which would cost the Mac a folder watch per page.
   */
  function openOwnStream() {
    if (ownStream || window.__homeRefresh) return;
    ownStream = true;
    const chat = window.__homeChatSync;
    let stream = null;
    let opened = 0;
    const open = () => {
      stream?.close();
      const mine = (opened += 1);
      stream = window.YanMacApi.subscribeEvents(`${API}/events?files=0${chat.wanted() ? "&sync=1" : ""}`, {
        onEvent: (name, data) => {
          if (mine !== opened) return;
          try {
            chat.event(name, JSON.parse(data || "{}"));
          } catch (err) {
            console.warn("[chat event]", err);
          }
        },
        onChange: (payload) => {
          if (mine === opened) window.__homeChatRefresh?.(payload);
        },
        onError: (err) => {
          if (err?.status === 401) chat.signedOut();
        },
      });
    };
    open();
    window.__homeStreamRestart = open;
    window.__homeStreamHealthy = () => Boolean(stream?.healthy());
  }

  /*
   * The last few chats and the chat list, kept in this browser. They live in
   * the same database as the home data copy (app.js), so everything that
   * deletes that one on sign-out or account change deletes these too. Nothing
   * is read before the session and access checks pass.
   */
  const SAVED_DB = "yl-home-trees";
  const SAVED_ACCOUNT_KEY = "yl-home-account";
  const SAVED_KEEP_MS = 7 * 24 * 60 * 60_000;
  const SAVED_CHATS_MAX = 12;
  const SAVED_CHAT_CHARS = 300_000;
  const SAVED_TOTAL_CHARS = 1_200_000;
  const SAVE_COPY_MS = 8000;
  const SAVE_LIST_GAP_MS = 60_000;
  const SAVED_CHAT_PREFIX = `chat|${API}|`;
  /** Session email once the checks passed. Empty: nothing is read or written. */
  let savedAccount = "";
  /** What this browser holds: when each was used, and its size. */
  /** @type {Map<string, { at: number, size: number }>} */
  const savedChats = new Map();
  /** @type {Set<string>} */
  const unsavedCopies = new Set();
  let saveCopyTimer = 0;
  let savedListCursor = "";
  let savedListAt = 0;

  const savedChatKey = (sid) => `${SAVED_CHAT_PREFIX}${sid}|${savedAccount}`;
  const savedListKey = () => `chatlist|${API}|${savedAccount}`;

  function savedDb(mode, use) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(SAVED_DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("trees");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        db.onversionchange = () => db.close();
        try {
          const tx = db.transaction("trees", mode);
          const out = use(tx.objectStore("trees"));
          tx.oncomplete = () => {
            db.close();
            resolve(out);
          };
          tx.onerror = tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        } catch (err) {
          db.close();
          reject(err);
        }
      };
    });
  }

  /** Signed out, or another account signed in, since this page loaded. */
  function savedAccountGone() {
    try {
      return (
        !savedAccount ||
        window.YanMacApi?.onlyAccount?.(savedAccount) === false ||
        localStorage.getItem(SAVED_ACCOUNT_KEY) !== savedAccount
      );
    } catch {
      return true;
    }
  }

  function clearSavedCopies() {
    savedAccount = "";
    savedChats.clear();
    unsavedCopies.clear();
    try {
      localStorage.removeItem(SAVED_ACCOUNT_KEY);
      indexedDB.deleteDatabase(SAVED_DB);
    } catch {
      /* private mode */
    }
  }

  /** @returns {Promise<string>} the account whose copies this page may use */
  async function checkSavedAccount() {
    const session = await Promise.resolve(window.__ylSession).catch(() => null);
    if (!session?.ok) return "";
    const data = session.data || {};
    if (data.authenticated === false) {
      clearSavedCopies();
      return "";
    }
    const email = String(data.email || "").trim().toLowerCase();
    if (!data.authenticated || !email) return "";
    const cfg = window.YL_HOME || {};
    const access = Array.isArray(cfg.allowedAccess) ? cfg.allowedAccess : ["full"];
    if (!access.includes(data.access)) {
      clearSavedCopies();
      return "";
    }
    const emails = (Array.isArray(cfg.allowedEmails) ? cfg.allowedEmails : []).map((e) =>
      String(e || "").trim().toLowerCase()
    );
    if (emails.length && !emails.includes(email)) return "";
    try {
      const last = localStorage.getItem(SAVED_ACCOUNT_KEY);
      if (last && last !== email) clearSavedCopies();
      localStorage.setItem(SAVED_ACCOUNT_KEY, email);
    } catch {
      return "";
    }
    return email;
  }

  async function loadSavedCopies() {
    savedAccount = await checkSavedAccount();
    if (!savedAccount) return;
    const account = savedAccount;
    const range = IDBKeyRange.bound(SAVED_CHAT_PREFIX, `${SAVED_CHAT_PREFIX}\uffff`);
    const got = await savedDb("readonly", (store) => ({
      list: store.get(savedListKey()),
      keys: store.getAllKeys(range),
      chats: store.getAll(range),
    }));
    if (savedAccount !== account || savedAccountGone()) return;
    const now = Date.now();
    const found = got.keys.result
      .map((key, i) => ({ key: String(key), row: got.chats.result[i] }))
      .filter((e) => e.key.endsWith(`|${account}`) && typeof e.row?.text === "string")
      .sort((a, b) => b.row.at - a.row.at);
    let total = 0;
    for (const { key, row } of found) {
      const sid = key.slice(SAVED_CHAT_PREFIX.length, -account.length - 1);
      total += row.text.length;
      savedChats.set(sid, { at: row.at, size: row.text.length });
      if (now - row.at > SAVED_KEEP_MS || total > SAVED_TOTAL_CHARS) continue;
      if (chatCopies.has(sid)) continue;
      const status = String(row.status || "idle");
      // Saved by an older page, which did not know what was at work. Read it again.
      const partial = status === "running" && typeof row.mainBusy !== "boolean";
      chatCopies.set(sid, {
        rev: partial ? "" : String(row.rev || ""),
        rows: JSON.parse(row.text),
        status,
        workingLabel: String(row.workingLabel || ""),
        mainBusy: row.mainBusy ?? status === "running",
        subagents: Array.isArray(row.subagents) ? row.subagents : [],
        parent: null,
        title: "",
      });
    }
    const list = got.list.result;
    if (list?.text && now - list.at < SAVED_KEEP_MS && !historyLoaded && !listCopy.cursor) {
      const saved = JSON.parse(list.text);
      listCopy.cursor = String(list.cursor || "");
      listCopy.drafts = saved.drafts;
      for (const row of saved.rows) listCopy.rows.set(String(row.sessionId), row);
      savedListCursor = listCopy.cursor;
      listIsSaved = true;
      applyListCopy(0);
    }
  }

  function saveCopySoon(sid) {
    if (!savedAccount) return;
    if (sid) unsavedCopies.add(sid);
    if (saveCopyTimer) return;
    saveCopyTimer = window.setTimeout(() => {
      if (window.requestIdleCallback) window.requestIdleCallback(saveCopies, { timeout: 5000 });
      else saveCopies();
    }, SAVE_COPY_MS);
  }

  /** @param {{ list?: boolean }} [opts] list: do not wait out the gap between list saves */
  function saveCopies(opts = {}) {
    window.clearTimeout(saveCopyTimer);
    saveCopyTimer = 0;
    if (savedAccountGone()) {
      unsavedCopies.clear();
      return;
    }
    const now = Date.now();
    /** @type {[string, object][]} */
    const puts = [];
    /** @type {string[]} */
    const drops = [];
    for (const sid of unsavedCopies) {
      const copy = chatCopies.get(sid);
      // Without a rev the next visit could not ask for changes only.
      // A subagent's thread would push out a chat from the list.
      if (!copy?.rev || !copy.rows.length || parentOf(sid)) continue;
      const text = JSON.stringify(copy.rows);
      if (text.length > SAVED_CHAT_CHARS) {
        if (savedChats.delete(sid)) drops.push(savedChatKey(sid));
        continue;
      }
      const { rev, status, workingLabel, mainBusy: main, subagents } = copy;
      puts.push([savedChatKey(sid), { at: now, rev, status, workingLabel, mainBusy: main, subagents, text }]);
      savedChats.set(sid, { at: now, size: text.length });
    }
    unsavedCopies.clear();
    let total = 0;
    let count = 0;
    for (const [sid, had] of [...savedChats].sort((a, b) => b[1].at - a[1].at)) {
      total += had.size;
      count += 1;
      const old = now - had.at > SAVED_KEEP_MS;
      if (count <= SAVED_CHATS_MAX && total <= SAVED_TOTAL_CHARS && !old) continue;
      savedChats.delete(sid);
      drops.push(savedChatKey(sid));
    }
    if (
      listCopy.cursor &&
      listCopy.cursor !== savedListCursor &&
      (opts.list || now - savedListAt > SAVE_LIST_GAP_MS)
    ) {
      savedListCursor = listCopy.cursor;
      savedListAt = now;
      const text = JSON.stringify({ rows: [...listCopy.rows.values()], drafts: listCopy.drafts });
      puts.push([savedListKey(), { at: now, cursor: listCopy.cursor, text }]);
    }
    if (!puts.length && !drops.length) return;
    savedDb("readwrite", (store) => {
      for (const [key, value] of puts) store.put(value, key);
      for (const key of drops) store.delete(key);
    }).catch(() => {});
  }

  function forgetSavedCopy(sid) {
    unsavedCopies.delete(sid);
    if (!savedChats.delete(sid) || savedAccountGone()) return;
    savedDb("readwrite", (store) => void store.delete(savedChatKey(sid))).catch(() => {});
  }

  /** Older versions kept the open transcript here, where sign-out does not reach it. */
  function dropOldTranscripts() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith("edu-chat-v1")) continue;
        const data = JSON.parse(localStorage.getItem(key) || "null");
        if (!data?.messages) continue;
        delete data.messages;
        localStorage.setItem(key, JSON.stringify(data));
      }
    } catch {
      /* private mode, or not ours */
    }
  }
  dropOldTranscripts();

  /** Copies from this device, or nothing after a moment. */
  const savedReady = Promise.race([
    loadSavedCopies().catch(() => {}),
    new Promise((resolve) => window.setTimeout(resolve, 1500)),
  ]);

  function noteOwnDraft(id) {
    const now = Date.now();
    for (const [key, at] of ownDraftWrites) {
      if (now - at > OWN_DRAFT_ECHO_MS) ownDraftWrites.delete(key);
    }
    if (id) ownDraftWrites.set(id, now);
  }

  function isOwnDraftEcho(id) {
    if (!id) return false;
    if (draftSaves.has(id) || draftIsBlocked(id)) return true;
    return Date.now() - (ownDraftWrites.get(id) || 0) < OWN_DRAFT_ECHO_MS;
  }
  /** Send button and a queued bubble. Hold, then release, to interrupt. */
  const HOLD_MS = 1000;
  const HOLD_LABEL = "one second";

  /** @type {HTMLElement|null} */
  let workingEl = null;
  /** Holds the row of subagent boxes, and the main agent's box under it. */
  /** @type {HTMLElement|null} */
  let workEl = null;
  /** Boxes on screen by subagent, working or ended. A subagent has only one. */
  /** @type {Map<string, { el: HTMLButtonElement, orb: { destroy(): void }|null, ended: boolean }>} */
  const subBoxes = new Map();
  /** @type {{ destroy: () => void }|null} */
  let workingOrb = null;
  let orbWaiting = false;
  let busyLabel = "Working…";
  let bubbleSeq = 0;

  /** Last GET chats payload. Drafts are { id, sessionId, text, title, files, created, updated }. */
  /** @type {{ sessionId?: string, title?: string, preview?: string, updated?: string, working?: boolean, unread?: boolean }[]} */
  let lastChats = [];
  /** @type {{ id: string, sessionId: string|null, text?: string, title?: string, files?: { id: string, name: string, mimeType?: string, size?: number }[], created?: string, updated?: string }[]} */
  let lastDrafts = [];
  let historyLoaded = false;
  /**
   * Sends that are not accepted yet (or accepted but not in GET chats yet).
   * @type {Map<string, { key: string, title: string, updated: string, sessionId: string, draftId: string, pending: boolean }>}
   */
  const pendingRows = new Map();
  /** @type {Map<string, Promise<void>>} */
  const draftSaves = new Map();
  /** What the newest of those saves holds. */
  /** @type {Map<string, { text: string, sessionId?: string }>} */
  const savingDrafts = new Map();
  /**
   * Draft ids whose server copy must not refill a composer. Set when a send
   * starts, because the box is cleared before the server deletes the draft.
   * A list refresh in that gap was putting the text back. A long draft save
   * makes the gap long enough to hit every time. A focused field then ignored
   * the later refresh that saw the delete.
   * @type {Map<string, { sends: number, until: number }>}
   */
  const blockedDrafts = new Map();
  /** Longer than GET /agent/chats, so a list request already in flight still loses. */
  const DRAFT_BLOCK_GRACE_MS = 35_000;
  /** Composer currently receiving a programmatic draft, so `input` does not count as typing. */
  let applyingComposer = null;
  /** Set when the Mac API has no drafts routes. Composers then stay local. */
  let draftsApiMissing = false;
  let launcherTimer = 0;
  const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
  const DRAFT_SAVE_MS = 500;
  const LAUNCHER_POLL_MS = 5000;

  function storageKey() {
    const email =
      typeof window.__homeUserEmail === "function"
        ? String(window.__homeUserEmail() || "").trim().toLowerCase()
        : "";
    return email ? `edu-chat-v1:${email}` : "edu-chat-v1";
  }

  function persistLocal() {
    try {
      localStorage.setItem(
        storageKey(),
        JSON.stringify({
          sessionId: rootOf(sessionId),
          preferPanel,
        })
      );
    } catch {
      /* ignore quota */
    }
  }

  function clearLocal() {
    try {
      localStorage.removeItem(storageKey());
    } catch {
      /* ignore */
    }
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(storageKey());
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object") return null;
      return data;
    } catch {
      return null;
    }
  }

  /* ── Model selector ─────────────────────────────────────────────────────
   * A pill at the top of each panel opens a grid of models by reasoning level.
   * The server says which models this person gets. Nothing here names a person.
   * Picks live under their own key, so clearing a transcript cannot lose one.
   */

  /** @typedef {{ model: string, effort: string }} ModelChoice */
  /** @typedef {{ key: string, name: string, version: string, efforts: string[], limited: boolean, resetAt: string }} ModelOption */

  // model-levels-start: server/web-model-levels.test.js runs this block on its own.
  /** Column order and names. A level the server adds later goes at the end. */
  const EFFORTS = [
    { id: "low", name: "Low", short: "Low" },
    { id: "medium", name: "Medium", short: "Med" },
    { id: "high", name: "High", short: "High" },
    { id: "xhigh", name: "Extra high", short: "X-high" },
  ];
  /** The server also lists Max, which has no column. A chat or a pick on it shows as Extra high. */
  const shownEffort = (effort) => (effort === "max" ? "xhigh" : effort);

  /** @returns {ModelChoice|null} */
  function cleanChoice(raw) {
    const model = String(raw?.model || "").trim();
    const effort = shownEffort(String(raw?.effort || "").trim());
    return model && effort ? { model, effort } : null;
  }

  /** @returns {ModelOption[]} */
  function readModelOptions(list) {
    /** @type {ModelOption[]} */
    const out = [];
    for (const row of Array.isArray(list) ? list : []) {
      const key = String(row?.key || "").trim();
      const efforts = (Array.isArray(row?.efforts) ? row.efforts : [])
        .map((e) => String(e || "").trim())
        .filter((e) => e && shownEffort(e) === e);
      if (!key || !efforts.length || out.some((m) => m.key === key)) continue;
      out.push({
        key,
        name: String(row.name || key),
        version: String(row.version || ""),
        efforts,
        limited: row.limited === true,
        resetAt: Number.isFinite(Date.parse(row.resetAt)) ? String(row.resetAt) : "",
      });
    }
    return out;
  }
  // model-levels-end
  const MODEL_CHEVRON =
    '<svg class="yan-model-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5 12 15l5.5-5.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const MAX_SAVED_PICKS = 40;
  const MODEL_RETRY_MS = 10_000;
  const MODEL_STALE_MS = 60_000;

  /** @typedef {{ models: ModelOption[], fallback: ModelChoice|null }} ModelOptions */

  /**
   * What each chat offers, by session. "" is a new chat. One that began on
   * another model keeps that model, and one with a fixed model offers none.
   * Missing until the server answers, and the chat then has no selector.
   */
  /** @type {Map<string, ModelOptions>} */
  const modelOptions = new Map();
  /** This person's sender id, from the same answer. "" until then. */
  let myKey = "";
  /** Cut-off replies being resumed right now, by the id on their error. */
  /** @type {Set<string>} */
  const resuming = new Set();
  /** What the server uses for each chat it has told us about, "" included. */
  /** @type {Map<string, ModelChoice|null>} */
  const sessionChoices = new Map();
  /** When a send last set a chat's choice, so an older reply cannot undo it. */
  /** @type {Map<string, number>} */
  const sessionChoiceSentAt = new Map();
  /** Choice for the visible thread while its first send has no session yet. */
  /** @type {ModelChoice|null} */
  let startingChoice = null;
  /** @type {Map<string, Promise<boolean>>} */
  const modelFetches = new Map();
  /** @type {Map<string, number>} */
  const modelFetchedAt = new Map();
  let modelResetTimer = 0;

  function sameChoice(a, b) {
    return Boolean(a && b && a.model === b.model && a.effort === b.effort);
  }

  function pickStoreKey() {
    return storageKey().replace("edu-chat-v1", `yl-chat-model-v1:${API}`);
  }

  /** Picks not sent yet. `fresh` is for new chats. In memory too, for a full store. */
  /** @type {{ key: string, fresh: ModelChoice|null, chats: Record<string, ModelChoice & { at: number }> }|null} */
  let pickCache = null;

  function savedPicks() {
    const key = pickStoreKey();
    if (pickCache && pickCache.key === key) return pickCache;
    let raw = null;
    try {
      raw = JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      /* start empty */
    }
    /** @type {Record<string, ModelChoice & { at: number }>} */
    const chats = {};
    for (const [sid, value] of Object.entries(raw?.chats || {})) {
      const choice = cleanChoice(value);
      if (choice) chats[sid] = { ...choice, at: Number(value.at) || 0 };
    }
    pickCache = { key, fresh: cleanChoice(raw?.fresh), chats };
    return pickCache;
  }

  function writePicks() {
    const store = savedPicks();
    const rows = Object.entries(store.chats).sort((a, b) => b[1].at - a[1].at);
    store.chats = Object.fromEntries(rows.slice(0, MAX_SAVED_PICKS));
    const text = JSON.stringify({ fresh: store.fresh, chats: store.chats });
    try {
      localStorage.setItem(store.key, text);
    } catch {
      // The store is full. The Mac keeps the transcript, so its copy here goes first.
      try {
        localStorage.removeItem(storageKey());
        localStorage.setItem(store.key, text);
      } catch {
        /* kept in memory */
      }
    }
  }

  window.addEventListener("storage", (event) => {
    if (event.key !== pickStoreKey()) return;
    pickCache = null;
    syncModelPickers();
  });

  const chatIdFor = (role) => (role === "thread" && sessionId) || "";
  /** @returns {ModelOptions|null} */
  const optionsFor = (role) => modelOptions.get(chatIdFor(role)) || null;
  const findModel = (options, key) => options?.models.find((m) => m.key === key) || null;

  /** The choice if this chat still offers it, else null. */
  function offeredChoice(raw, options) {
    const choice = cleanChoice(raw);
    const model = choice && findModel(options, choice.model);
    if (!model || !model.efforts.includes(choice.effort)) return null;
    return choice;
  }

  function defaultChoice(options) {
    const first = options?.models[0];
    return (
      offeredChoice(options?.fallback, options) ||
      (first ? { model: first.key, effort: first.efforts[0] } : null)
    );
  }

  /**
   * What a composer's next message uses. Null while it is not known, and the
   * server then keeps the chat's own choice.
   * @param {"history"|"thread"} role
   * @returns {ModelChoice|null}
   */
  function choiceFor(role) {
    const options = optionsFor(role);
    if (!options?.models.length) return null;
    const picks = savedPicks();
    const id = chatIdFor(role);
    // The thread that started a subagent chose its model, so the default says nothing about it.
    const guess = id && parentOf(id) ? null : defaultChoice(options);
    return (
      (role === "thread" && !id && offeredChoice(startingChoice, options)) ||
      offeredChoice(id ? picks.chats[id] : picks.fresh, options) ||
      offeredChoice(sessionChoices.get(id), options) ||
      guess
    );
  }

  /** The choice to send. A saved pick still counts when the options never loaded. */
  function choiceToSend(role) {
    if (optionsFor(role)) return choiceFor(role);
    const picks = savedPicks();
    const id = chatIdFor(role);
    if (id) return cleanChoice(picks.chats[id]);
    return (role === "thread" && startingChoice) || picks.fresh;
  }

  /** @param {"history"|"thread"} role @param {ModelChoice} choice */
  function setChoice(role, choice) {
    const options = optionsFor(role);
    const next = offeredChoice(choice, options);
    if (!next || findModel(options, next.model)?.limited) return;
    const picks = savedPicks();
    if (role === "thread" && sessionId) {
      if (sameChoice(next, sessionChoices.get(sessionId))) delete picks.chats[sessionId];
      else picks.chats[sessionId] = { ...next, at: Date.now() };
      writePicks();
    } else if (role === "thread" && startingChoice) {
      startingChoice = next;
    } else {
      picks.fresh = sameChoice(next, defaultChoice(options)) ? null : next;
      writePicks();
    }
    syncModelPickers();
  }

  /** The server took this choice for this chat. */
  function noteChoiceSent(sid, choice) {
    if (!sid || !choice) return;
    sessionChoices.set(sid, choice);
    sessionChoiceSentAt.set(sid, Date.now());
    const picks = savedPicks();
    if (sameChoice(cleanChoice(picks.chats[sid]), choice)) {
      delete picks.chats[sid];
      writePicks();
    }
    syncModelPickers();
  }

  /** The pick for a new chat belongs to the chat it started. The next one begins on the default. */
  function spendNewChatPick(sent) {
    const picks = savedPicks();
    if (!picks.fresh || !sameChoice(picks.fresh, sent)) return;
    picks.fresh = null;
    writePicks();
  }

  /** A new chat got its session. A pick made while it was starting stays with it. */
  function adoptStartingChoice(sid, sent) {
    const picked = startingChoice;
    startingChoice = null;
    if (picked && !sameChoice(picked, sent)) {
      savedPicks().chats[sid] = { ...picked, at: Date.now() };
      writePicks();
    }
    // It offers what any new chat does, so the pill does not blink out.
    const options = modelOptions.get("");
    if (sent && options && !modelOptions.has(sid)) modelOptions.set(sid, options);
    noteChoiceSent(sid, sent);
  }

  /** The Mac no longer has this chat. Its unsent pick goes to the next new one. */
  function rescuePick(sid) {
    const picks = savedPicks();
    const pick = sid ? cleanChoice(picks.chats[sid]) : null;
    if (!pick) return;
    delete picks.chats[sid];
    if (!picks.fresh) picks.fresh = pick;
    writePicks();
  }

  const allModels = () => [...modelOptions.values()].flatMap((options) => options.models);

  /**
   * @param {string|null} sid
   * @returns {Promise<boolean>} true when the server answered with options
   */
  function loadModelOptions(sid) {
    const id = String(sid || "");
    const running = modelFetches.get(id);
    if (running) return running;
    if (!window.YanMacApi) return Promise.resolve(false);
    const startedAt = Date.now();
    modelFetchedAt.set(id, startedAt);
    const run = (async () => {
      try {
        const res = await window.YanMacApi.macFetch(
          `${API}/agent/model-options${id ? `?sessionId=${encodeURIComponent(id)}` : ""}`,
          { method: "GET", timeoutMs: 15_000 }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !Array.isArray(data?.models)) return false;
        const models = readModelOptions(data.models);
        modelOptions.set(id, { models, fallback: cleanChoice(data.default) });
        if (data.me && data.me !== myKey) {
          myKey = String(data.me);
          if (messages.some((m) => m?.resume || m?.blocked)) renderMessagesDom();
        }
        // Limits belong to the person, so every other chat's list has them too.
        for (const other of allModels()) {
          const news = models.find((m) => m.key === other.key);
          if (news) Object.assign(other, { limited: news.limited, resetAt: news.resetAt });
        }
        if ((sessionChoiceSentAt.get(id) || 0) <= startedAt) {
          sessionChoices.set(id, cleanChoice(data.current));
        }
        scheduleModelReset();
        syncModelPickers();
        return true;
      } catch (err) {
        console.warn("[home-chat] model options", err);
        return false;
      }
    })().finally(() => modelFetches.delete(id));
    modelFetches.set(id, run);
    return run;
  }

  /** Ask for whatever the open composers still need. Failed tries wait a bit. */
  function wantModelOptions(maxAge = Infinity) {
    const ids = new Set();
    if (maxAge !== Infinity || !modelOptions.has("")) ids.add("");
    if (showThread && sessionId && (maxAge !== Infinity || !sessionChoices.has(sessionId))) {
      ids.add(sessionId);
    }
    for (const id of ids) {
      const age = Date.now() - (modelFetchedAt.get(id) || 0);
      if (age > (maxAge === Infinity ? MODEL_RETRY_MS : maxAge)) loadModelOptions(id);
    }
  }

  /** Ask again once the next limit ends, so the row comes back by itself. */
  function scheduleModelReset() {
    window.clearTimeout(modelResetTimer);
    const next = Math.min(
      ...allModels()
        .filter((m) => m.limited && m.resetAt)
        .map((m) => Date.parse(m.resetAt))
    );
    if (!Number.isFinite(next)) return;
    const wait = Math.max(30_000, next - Date.now() + 2000);
    if (wait > 24 * 60 * 60 * 1000) return;
    modelResetTimer = window.setTimeout(() => {
      loadModelOptions(null);
      if (sessionId) loadModelOptions(sessionId);
    }, wait);
  }

  /** "6:40 PM", "Tue 6:40 PM" or "Jan 4". Empty when the server gave no time. */
  function resetClock(iso) {
    const at = new Date(iso || NaN);
    if (Number.isNaN(at.getTime())) return "";
    const days = Math.round(
      (new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5
    );
    if (days > 6) return at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const clock = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    if (days <= 0) return clock;
    return `${at.toLocaleDateString("en-US", { weekday: "short" })} ${clock}`;
  }

  /**
   * A refused send. Show the limit in the grid now, then let the server confirm.
   * A model this person may not use drops out of the saved picks, or every
   * retry would be refused the same way.
   */
  function noteModelRefusal(data, sid, choice) {
    if (data?.code === "model_limit") {
      const key = String(data.model || choice?.model || "");
      for (const model of allModels().filter((m) => m.key === key)) {
        model.limited = true;
        if (Number.isFinite(Date.parse(data.resetAt))) model.resetAt = String(data.resetAt);
      }
    } else if (data?.code === "model_not_allowed") {
      const picks = savedPicks();
      if (sid) delete picks.chats[sid];
      if (sameChoice(picks.fresh, choice)) picks.fresh = null;
      if (sameChoice(startingChoice, choice)) startingChoice = null;
      writePicks();
    } else {
      return;
    }
    syncModelPickers();
    loadModelOptions(null);
    if (sid) loadModelOptions(sid);
  }

  /** @type {ReturnType<typeof buildModelPicker>[]} */
  const modelPickers = [];

  /** @param {ReturnType<typeof bindComposer>} composer */
  function buildModelPicker(composer) {
    const { role, column, panel, frame } = composer;
    const id = `home-chat-models-${role}`;
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "yan-model-pill";
    pill.dataset.liquidGlass = "rounded";
    pill.dataset.lgRadius = "16";
    pill.dataset.filterId = `lg-${id}-pill`;
    pill.setAttribute("aria-haspopup", "dialog");
    pill.setAttribute("aria-expanded", "false");
    pill.setAttribute("aria-controls", id);
    pill.hidden = true;
    const board = document.createElement("div");
    board.id = id;
    board.className = "yan-model-board";
    board.dataset.liquidGlass = "rounded";
    board.dataset.filterId = `lg-${id}`;
    board.setAttribute("role", "dialog");
    board.setAttribute("aria-label", "Model settings");
    board.hidden = true;
    const grid = document.createElement("div");
    grid.className = "yan-model-grid";
    grid.setAttribute("role", "radiogroup");
    grid.setAttribute("aria-label", "Model and reasoning");
    board.appendChild(grid);
    // Over the panel, not in it. The panel has its own backdrop blur in Safari
    // and on phones, and a blur nested inside that cannot see the chat text.
    frame.append(pill, board);

    let structure = "";
    let label = "";
    let lensPlaced = false;
    /** @type {HTMLElement[]} */
    let cells = [];
    let columns = 0;
    let dragging = false;

    const isOpen = () => !board.hidden;
    const usable = (cell) => Boolean(cell) && cell.getAttribute("aria-disabled") !== "true";

    function pickCell(cell) {
      if (!usable(cell)) return;
      const now = choiceFor(role);
      const { model, effort } = cell.dataset;
      if (now && now.model === model && now.effort === effort) return;
      setChoice(role, { model, effort });
    }

    function placeLens() {
      const lens = grid.querySelector(".yan-model-lens");
      const on = cells.find((c) => c.getAttribute("aria-checked") === "true");
      if (!lens) return;
      lens.hidden = !on;
      if (!on?.offsetWidth) {
        lensPlaced = false;
        return;
      }
      if (!lensPlaced) lens.style.transition = "none";
      lens.style.width = `${on.offsetWidth}px`;
      lens.style.height = `${on.offsetHeight}px`;
      lens.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
      if (!lensPlaced) {
        void lens.offsetWidth;
        lens.style.transition = "";
        lensPlaced = true;
      }
    }

    function buildGrid() {
      const { models } = optionsFor(role);
      const known = EFFORTS.filter((e) => models.some((m) => m.efforts.includes(e.id)));
      const extra = [...new Set(models.flatMap((m) => m.efforts))]
        .filter((e) => !EFFORTS.some((k) => k.id === e))
        .map((e) => ({ id: e, name: e, short: e }));
      const efforts = [...known, ...extra];
      const focused = grid.contains(document.activeElement) ? document.activeElement : null;
      const focusKey = focused?.dataset.pick || "";
      columns = efforts.length;
      board.style.setProperty("--model-cols", String(columns));
      const esc = escapeHtml;
      const head = efforts
        .map((e) => `<span class="yan-model-col" data-effort="${esc(e.id)}">${esc(e.short)}</span>`)
        .join("");
      const rows = models.map((m) => {
        const full = `${m.name} ${m.version}`.trim();
        const back = m.limited ? resetClock(m.resetAt) : "";
        const why = m.limited ? `, limit reached${back ? `, back ${back}` : ""}` : "";
        const dots = efforts
          .map((e, i) => {
            const off = m.limited || !m.efforts.includes(e.id);
            return `<button type="button" class="yan-model-cell" role="radio" aria-checked="false" tabindex="-1" data-pick="${esc(m.key)}:${esc(e.id)}" data-model="${esc(m.key)}" data-effort="${esc(e.id)}" style="--i:${i}" aria-label="${esc(`${full}, ${e.name}${why}`)}"${off ? ' aria-disabled="true"' : ""}></button>`;
          })
          .join("");
        const note = m.limited
          ? `<span class="yan-model-note">Limit reached.${back ? ` Back ${esc(back)}.` : ""}</span>`
          : "";
        return `<span class="yan-model-row${m.limited ? " is-limited" : ""}" data-model="${esc(m.key)}"><span>${esc(m.name)}</span> <span class="yan-model-ver">${esc(m.version)}</span></span>${dots}${note}`;
      });
      grid.innerHTML = `<span class="yan-model-lens" aria-hidden="true"></span><span></span>${head}${rows.join("")}`;
      cells = [...grid.querySelectorAll(".yan-model-cell")];
      lensPlaced = false;
      if (focusKey) {
        const again = [...grid.querySelectorAll("[data-pick]")].find(
          (el) => el.dataset.pick === focusKey && !el.disabled
        );
        (again || pill).focus({ preventScroll: true });
      }
    }

    function sync() {
      const choice = choiceFor(role);
      const showing = Boolean(choice) && !panel.hidden && !column.hidden;
      pill.hidden = !showing;
      if (!showing) {
        close(false);
        return;
      }
      const options = optionsFor(role);
      const nextStructure = JSON.stringify(options.models);
      const rebuilt = nextStructure !== structure;
      if (rebuilt) {
        structure = nextStructure;
        buildGrid();
      }
      const model = findModel(options, choice.model);
      const effort = EFFORTS.find((e) => e.id === choice.effort) || {
        name: choice.effort,
        short: choice.effort,
      };
      const back = model.limited ? resetClock(model.resetAt) : "";
      const nextLabel = JSON.stringify([choice, model.name, model.version, model.limited, back]);
      const relabel = nextLabel !== label;
      if (relabel) {
        label = nextLabel;
        const tail = model.limited
          ? `<span class="yan-model-level">${back ? `back ${escapeHtml(back)}` : "limit reached"}</span>`
          : `<span class="yan-model-level"><span class="yan-model-long">${escapeHtml(effort.name)}</span><span class="yan-model-short">${escapeHtml(effort.short)}</span></span>`;
        pill.innerHTML = `<span class="yan-model-name">${escapeHtml(model.name)} <span class="yan-model-ver">${escapeHtml(model.version)}</span></span>${tail}${MODEL_CHEVRON}`;
        pill.classList.toggle("is-limited", model.limited);
        pill.setAttribute(
          "aria-label",
          `${role === "history" ? "Your next new chat uses" : "This chat uses"} ${model.name} ${model.version}, ${effort.name}${model.limited ? `. Limit reached${back ? `, back ${back}` : ""}` : ""}. Change`
        );
      }
      for (const cell of cells) {
        const on = cell.dataset.model === choice.model && cell.dataset.effort === choice.effort;
        cell.setAttribute("aria-checked", String(on));
        cell.tabIndex = on ? 0 : -1;
      }
      for (const el of grid.querySelectorAll(".yan-model-col[data-effort]")) {
        el.classList.toggle("is-on", el.dataset.effort === choice.effort);
      }
      for (const el of grid.querySelectorAll(".yan-model-row")) {
        el.classList.toggle("is-on", el.dataset.model === choice.model);
      }
      if (isOpen()) placeLens();
      // The lens map is cut to the pill's size, and a new label changes that.
      if (relabel || (rebuilt && isOpen())) refreshGlass();
    }

    function close(refocus) {
      if (!isOpen()) return false;
      dragging = false;
      board.hidden = true;
      lensPlaced = false;
      pill.setAttribute("aria-expanded", "false");
      if (refocus) pill.focus({ preventScroll: true });
      return true;
    }

    /** @param {boolean} byKeyboard only then does the focused level get a ring */
    function open(byKeyboard) {
      closeModelBoards();
      board.hidden = false;
      pill.setAttribute("aria-expanded", "true");
      sync();
      refreshGlass();
      const first = cells.find((c) => c.getAttribute("aria-checked") === "true") || cells[0];
      first?.focus({ preventScroll: true, focusVisible: byKeyboard });
      wantModelOptions(5000);
    }

    pill.addEventListener("click", (event) => {
      if (isOpen()) close(true);
      else open(event.detail === 0);
    });
    grid.addEventListener("pointerdown", (event) => {
      const cell = event.target.closest(".yan-model-cell");
      if (!cell || event.button) return;
      dragging = true;
      if (cell.hasPointerCapture?.(event.pointerId)) {
        cell.releasePointerCapture(event.pointerId);
      }
      pickCell(cell);
    });
    window.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      const cell = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest?.(".yan-model-cell");
      if (cell && grid.contains(cell)) pickCell(cell);
    });
    for (const type of ["pointerup", "pointercancel"]) {
      window.addEventListener(type, () => {
        dragging = false;
      });
    }
    grid.addEventListener("click", (event) => {
      const cell = event.target.closest(".yan-model-cell");
      // A pointer already picked on the way down. This is Space or a screen reader.
      if (cell && event.detail === 0) pickCell(cell);
    });
    grid.addEventListener("keydown", (event) => {
      const at = cells.indexOf(document.activeElement);
      if (at < 0) return;
      if (event.key === "Enter") {
        event.preventDefault();
        pickCell(cells[at]);
        close(true);
        return;
      }
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[event.key];
      const rowStart = at - (at % columns);
      const row = cells.slice(rowStart, rowStart + columns);
      let next = null;
      if (event.key === "Home") next = row.find(usable);
      else if (event.key === "End") next = row.reverse().find(usable);
      else if (step) {
        // Skip what cannot be picked. Left and right stay in the row.
        for (let i = at + step; cells[i]; i += step) {
          if (Math.abs(step) === 1 && (i < rowStart || i >= rowStart + columns)) break;
          if (usable(cells[i])) {
            next = cells[i];
            break;
          }
        }
      } else return;
      event.preventDefault();
      if (!next) return;
      next.focus({ preventScroll: true });
      pickCell(next);
    });
    board.addEventListener("focusout", (event) => {
      const to = event.relatedTarget;
      if (to && !board.contains(to) && to !== pill) close(false);
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (isOpen() && !board.contains(event.target) && !pill.contains(event.target)) close(false);
      },
      true
    );
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => {
        if (!isOpen()) return;
        lensPlaced = false;
        placeLens();
      }).observe(grid);
    }
    /** False when this page has an older copy of the chat styles. */
    const styled = () => getComputedStyle(pill).position === "absolute";
    const remove = () => {
      pill.remove();
      board.remove();
    };
    return { sync, close, isOpen, styled, remove };
  }

  const modelBoardOpen = () => modelPickers.some((picker) => picker.isOpen());
  let modelsUnstyled = false;

  function closeModelBoards(refocus = false) {
    let closed = false;
    for (const picker of modelPickers) closed = picker.close(refocus) || closed;
    return closed;
  }

  function syncModelPickers() {
    if (!modelOptions.size || modelsUnstyled) return;
    if (!modelPickers.length) {
      modelPickers.push(...composers.map(buildModelPicker));
      if (!modelPickers.every((picker) => picker.styled())) {
        modelsUnstyled = true;
        for (const picker of modelPickers.splice(0)) picker.remove();
        return;
      }
      root.classList.add("has-models");
    }
    for (const picker of modelPickers) picker.sync();
  }

  // Escape shuts the grid first. Capture, because Escape also closes the chat.
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !closeModelBoards(true)) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true
  );

  function ensureChipsEl(composer) {
    if (composer.chipsEl) return composer.chipsEl;
    const chipsEl = document.createElement("div");
    chipsEl.className = "yan-chat-attach-chips";
    chipsEl.hidden = true;
    // In the column, not the pill, so tiles skip the pill's magnetic transform.
    composer.column.appendChild(chipsEl);
    composer.chipsEl = chipsEl;
    return chipsEl;
  }

  function fileExtLabel(name) {
    const m = String(name || "").match(/\.([A-Za-z0-9]{1,10})$/);
    return m ? `.${m[1].toLowerCase()}` : "file";
  }

  function fileStem(name) {
    const raw = String(name || "");
    const m = raw.match(/^(.+)\.[A-Za-z0-9]{1,10}$/);
    return m ? m[1] : raw;
  }

  const FILE_TAG_RE = /(?:^|\n)\[\d+ files?: ([^\]]+)\]\s*$/;
  const FILE_FENCE_RE = /```chat-files\s*\n([\s\S]*?)\n```/g;
  /** Local File bytes for a bubble the server has not accepted yet. */
  const pendingLocalFiles = new WeakMap();

  function normalizeMessageFiles(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const row of raw) {
      const name = String(row?.name || "")
        .replace(/\\/g, "/")
        .split("/")
        .pop()
        .trim();
      if (!name || name === "." || name === "..") continue;
      out.push({ name, mimeType: String(row?.mimeType || "") });
      if (out.length >= 16) break;
    }
    return out;
  }

  /**
   * Text under the tiles, plus the files. Strips the old inline tag.
   * @param {{ content?: string, files?: { name: string, mimeType?: string }[] }} msg
   */
  function presentMessage(msg) {
    let text = String(msg?.content || "");
    const fromFence = [];
    text = text.replace(FILE_FENCE_RE, (_, body) => {
      try {
        fromFence.push(...normalizeMessageFiles(JSON.parse(String(body || ""))));
      } catch {
        /* drop the fence */
      }
      return "\n";
    });
    const tag = text.match(FILE_TAG_RE);
    let fromTag = [];
    if (tag) {
      fromTag = normalizeMessageFiles(tag[1].split(", ").map((name) => ({ name })));
      text = text.slice(0, tag.index).trim();
    } else {
      text = text.trim();
    }
    const structured = normalizeMessageFiles(msg?.files);
    const files = structured.length ? structured : fromFence.length ? fromFence : fromTag;
    if (files.length && (text === "(attachment)" || text === "(empty)")) text = "";
    return { text, files };
  }

  /** Session id when another agent mailed this bubble. Empty when the person typed it. */
  function agentMailId(msg) {
    return String(msg && msg.mailFrom ? msg.mailFrom : "").trim();
  }

  function isRasterImageName(name) {
    return /\.(png|jpe?g|gif|webp|heic|avif)$/i.test(String(name || ""));
  }

  function typeForFileName(name) {
    const ext = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
    const map = {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      heic: "image/heic",
      avif: "image/avif",
      txt: "text/plain; charset=utf-8",
      md: "text/markdown; charset=utf-8",
      csv: "text/csv; charset=utf-8",
      json: "application/json; charset=utf-8",
      html: "text/html; charset=utf-8",
      htm: "text/html; charset=utf-8",
      mp3: "audio/mpeg",
      mp4: "video/mp4",
      mov: "video/quicktime",
    };
    return map[ext] || "";
  }

  function sentFileHref(name) {
    if (!sessionId || !name) return "";
    const qs = new URLSearchParams({ sessionId, name });
    return `${API}/agent/file?${qs}`;
  }

  /**
   * Open a blob in a new tab. `noopener` makes window.open return null even
   * when the tab opened, and a download attribute then saves the file.
   */
  function openBlobTab(blob) {
    const url = URL.createObjectURL(blob);
    const opened = window.open(url, "_blank");
    if (opened) {
      opened.opener = null;
    } else {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function openLocalSentFile(localFile) {
    const type = localFile.type || typeForFileName(localFile.name);
    const blob =
      type && type !== localFile.type ? new Blob([localFile], { type }) : localFile;
    openBlobTab(blob);
  }

  /**
   * Same open as a todo file: pictures follow the link, everything else is a
   * blob tab. The link itself is the fallback when this fetch cannot run.
   */
  async function openSentFile(file) {
    const name = String(file?.name || "");
    if (!name || !sessionId || !window.YanMacApi) return;
    const qs = new URLSearchParams({ sessionId, name });
    try {
      const res = await window.YanMacApi.macFetch(`${API}/agent/file?${qs}`, {
        timeoutMs: 120_000,
        headers: { Accept: "*/*" },
      });
      if (!res.ok) return;
      let blob = await res.blob();
      const type = typeForFileName(name);
      if (type && (!blob.type || blob.type === "application/octet-stream")) {
        blob = new Blob([blob], { type });
      }
      openBlobTab(blob);
    } catch {
      /* the tile link still opens the file */
    }
  }

  function appendSentFileTiles(turn, msg) {
    const { files } = presentMessage(msg);
    if (!files.length || msg.role !== "user") return;
    const row = document.createElement("div");
    row.className = "yan-chat-msg-files";
    const locals = pendingLocalFiles.get(msg) || [];
    for (const file of files) {
      const tile = document.createElement("a");
      tile.className = "yan-chat-attach-tile";
      tile.title = file.name;
      tile.setAttribute("aria-label", `Open ${file.name}`);
      const href = sentFileHref(file.name);
      if (href) {
        tile.href = href;
        tile.target = "_blank";
        tile.rel = "noopener noreferrer";
      }
      const ext = document.createElement("span");
      ext.className = "yan-chat-attach-tile-ext";
      ext.setAttribute("aria-hidden", "true");
      const extText = fileExtLabel(file.name);
      ext.textContent = extText;
      ext.classList.toggle("is-long", extText.length > 5);
      const name = document.createElement("span");
      name.className = "yan-chat-attach-tile-name";
      name.setAttribute("aria-hidden", "true");
      name.textContent = fileStem(file.name);
      tile.appendChild(ext);
      tile.appendChild(name);
      const local = locals.find((f) => f && f.name === file.name) || null;
      tile.addEventListener("click", (event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        if (local instanceof File) {
          event.preventDefault();
          openLocalSentFile(local);
          return;
        }
        // Pictures follow the link, same as a file on a todo. The new tab's
        // address is the file itself.
        if (href && isRasterImageName(file.name)) return;
        event.preventDefault();
        if (href) openSentFile(file);
      });
      row.appendChild(tile);
      window.lgBindMagnetic?.(tile, 0.2);
    }
    turn.appendChild(row);
  }

  function renderChips(composer) {
    const el = ensureChipsEl(composer);
    el.innerHTML = "";
    const had = composer.column.classList.contains("has-attachments");
    if (!composer.pendingFiles.length) {
      el.hidden = true;
      composer.column.classList.remove("has-attachments");
      if (had) scheduleGlassRefresh();
      return;
    }
    el.hidden = false;
    composer.column.classList.add("has-attachments");
    if (!had) scheduleGlassRefresh();
    for (const item of composer.pendingFiles) {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "yan-chat-attach-tile";
      tile.classList.toggle("is-uploading", item.uploading);
      tile.title = item.name;
      tile.setAttribute("aria-label", `Remove ${item.name}`);
      const ext = document.createElement("span");
      ext.className = "yan-chat-attach-tile-ext";
      ext.setAttribute("aria-hidden", "true");
      const extText = fileExtLabel(item.name);
      ext.textContent = extText;
      ext.classList.toggle("is-long", extText.length > 5);
      const name = document.createElement("span");
      name.className = "yan-chat-attach-tile-name";
      name.setAttribute("aria-hidden", "true");
      name.textContent = fileStem(item.name);
      tile.appendChild(ext);
      tile.appendChild(name);
      tile.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        removePendingFile(composer, item.id);
      });
      el.appendChild(tile);
      window.lgBindMagnetic?.(tile, 0.2);
    }
  }

  function localFileId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function newDraftId() {
    try {
      if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
    } catch {
      /* fall through */
    }
    return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }

  function draftPath(id, suffix = "") {
    return `${API}/agent/drafts/${encodeURIComponent(id)}${suffix}`;
  }

  function validDraft(d) {
    return Boolean(d && typeof d === "object" && DRAFT_ID_RE.test(String(d.id || "")));
  }

  function upsertLocalDraft(draft) {
    if (!validDraft(draft)) return;
    listCopy.drafts = [draft, ...listCopy.drafts.filter((d) => d?.id !== draft.id)];
    lastDrafts = [draft, ...lastDrafts.filter((d) => d.id !== draft.id)].sort(
      (a, b) => (Date.parse(b.updated || "") || 0) - (Date.parse(a.updated || "") || 0)
    );
    for (const composer of composers) {
      if (composer.draftId === draft.id) composer.draftUpdated = String(draft.updated || "");
    }
  }

  /** @param {string} id @param {{ unsent?: boolean }} [opts] unsent: the server still has it */
  function removeLocalDraft(id, opts = {}) {
    if (!id) return;
    if (!opts.unsent) listCopy.drafts = listCopy.drafts.filter((d) => d?.id !== id);
    lastDrafts = lastDrafts.filter((d) => d.id !== id);
  }

  function blockDraft(id) {
    if (!id) return;
    const prev = blockedDrafts.get(id);
    blockedDrafts.set(id, { sends: (prev?.sends || 0) + 1, until: 0 });
  }

  function draftIsBlocked(id) {
    if (!id) return false;
    const row = blockedDrafts.get(id);
    if (!row) return false;
    if (row.sends > 0) return true;
    if (row.until > Date.now()) return true;
    blockedDrafts.delete(id);
    return false;
  }

  /** Send failed. The draft should be allowed back into the box. */
  function releaseDraftBlock(id) {
    if (id) blockedDrafts.delete(id);
  }

  /** Send accepted. Keep dropping stale list responses for a bit. */
  function finishDraftBlock(id) {
    const row = id ? blockedDrafts.get(id) : null;
    if (!row) return;
    row.sends = Math.max(0, row.sends - 1);
    if (row.sends > 0) return;
    row.until = Date.now() + DRAFT_BLOCK_GRACE_MS;
  }

  /** A user kept typing into this draft during the send. Keep that server echo. */
  function composerHoldsDraftText(id, text) {
    const next = String(text || "");
    return composers.some(
      (c) => c.draftId === id && c.userEdited && String(c.input?.value || "") === next
    );
  }

  /** Express answers unknown routes with a 404 page, not { ok }. */
  function isMissingRoute(res, data) {
    return (
      (res.status === 404 || res.status === 405 || res.status === 501) &&
      !(data && typeof data === "object" && "ok" in data)
    );
  }

  function markDraftsMissing() {
    if (draftsApiMissing) return;
    draftsApiMissing = true;
    console.warn("[home-chat] drafts API unavailable; keeping composers local");
  }

  /** Binds the composer to a draft id on its first edit. */
  function ensureComposerDraft(composer) {
    if (composer.draftId) return composer.draftId;
    if (composer.role === "thread" && sessionId) {
      const id = `s-${sessionId}`;
      if (!DRAFT_ID_RE.test(id)) return null;
      composer.draftId = id;
      composer.draftSessionId = sessionId;
    } else {
      composer.draftId = newDraftId();
      composer.draftSessionId = null;
    }
    composer.draftUpdated = "";
    return composer.draftId;
  }

  /** Focused with content, unsaved, or mid-upload: a remote refresh must not touch it. */
  function composerBusy(composer) {
    const hasContent =
      Boolean(String(composer.input?.value || "").length) || composer.pendingFiles.length > 0;
    if (composer.dirty || composer.saveTimer) return true;
    if (composer.draftId && draftSaves.has(composer.draftId)) return true;
    if (composer.pendingFiles.some((f) => f.uploading)) return true;
    return hasContent && document.activeElement === composer.input;
  }

  /**
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {object} draft
   */
  function applyDraftToComposer(composer, draft) {
    if (draftIsBlocked(draft?.id)) return;
    applyingComposer = composer;
    try {
      window.clearTimeout(composer.saveTimer);
      composer.saveTimer = 0;
      composer.dirty = false;
      composer.userEdited = false;
      composer.draftId = String(draft.id);
      composer.draftSessionId = draft.sessionId ? String(draft.sessionId) : null;
      composer.draftUpdated = String(draft.updated || "");
      if (composer.input) composer.input.value = String(draft.text || "");
      composer.pendingFiles = (Array.isArray(draft.files) ? draft.files : [])
        .filter((f) => f && f.id)
        .map((f) => ({
          id: localFileId(),
          file: null,
          name: String(f.name || "file"),
          mimeType: String(f.mimeType || "application/octet-stream"),
          size: Number(f.size) || 0,
          serverId: String(f.id),
          uploading: false,
        }));
      renderChips(composer);
      syncComposerSize(composer);
    } finally {
      if (applyingComposer === composer) applyingComposer = null;
    }
  }

  function clearComposerUi(composer) {
    composer.pendingFiles = [];
    if (composer.input) {
      composer.input.value = "";
      composer.input.disabled = false;
    }
    renderChips(composer);
    syncComposerSize(composer);
    composer.userEdited = false;
  }

  function unbindComposerDraft(composer) {
    window.clearTimeout(composer.saveTimer);
    composer.saveTimer = 0;
    composer.dirty = false;
    composer.draftId = null;
    composer.draftSessionId = null;
    composer.draftUpdated = "";
  }

  /**
   * PUTs are chained per draft so an older body never lands after a newer one.
   * @param {string} id
   * @param {{ text: string, sessionId?: string }} body
   */
  function saveDraft(id, body) {
    const prev = draftSaves.get(id) || Promise.resolve();
    savingDrafts.set(id, body);
    const run = prev
      .catch(() => {})
      .then(async () => {
        if (draftsApiMissing || !window.YanMacApi) return;
        noteOwnDraft(id);
        const res = await window.YanMacApi.macFetch(draftPath(id), {
          method: "PUT",
          json: body,
          timeoutMs: 30_000,
        });
        const data = await res.json().catch(() => null);
        noteOwnDraft(id);
        if (isMissingRoute(res, data)) {
          markDraftsMissing();
          return;
        }
        if (!res.ok) throw new Error(data?.error || `draft save failed (${res.status})`);
        if (data?.draft) {
          // The save that was already in flight when Send was clicked echoes the
          // message we just cleared. Do not put that text back on the draft list.
          if (!(draftIsBlocked(id) && !composerHoldsDraftText(id, data.draft.text))) {
            upsertLocalDraft(data.draft);
          }
        } else removeLocalDraft(id);
        for (const composer of composers) {
          if (composer.draftId === id) composer.draftTouchedAt = Date.now();
        }
        renderHistoryList();
      })
      .catch((err) => {
        console.warn("[home-chat] draft save", err);
        for (const composer of composers) {
          if (composer.draftId === id) composer.dirty = true;
        }
      });
    draftSaves.set(id, run);
    run.finally(() => {
      if (draftSaves.get(id) !== run) return;
      draftSaves.delete(id);
      savingDrafts.delete(id);
    });
    return run;
  }

  /** Fire-and-forget request that survives pagehide. */
  function keepaliveJson(method, path, body) {
    const api = window.YanMacApi;
    const token = api?.peekMacToken?.();
    const base = window.__yanMacApiBase;
    if (!token || !base) {
      api?.macFetch(path, { method, json: body, timeoutMs: 15_000 }).catch(() => {});
      return;
    }
    try {
      fetch(`${String(base).replace(/\/$/, "")}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  /**
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {{ keepalive?: boolean }} [opts]
   */
  function flushDraft(composer, opts = {}) {
    window.clearTimeout(composer.saveTimer);
    composer.saveTimer = 0;
    const id = composer.draftId;
    if (!id || !composer.dirty || draftsApiMissing) return Promise.resolve();
    composer.dirty = false;
    /** @type {{ text: string, sessionId?: string }} */
    const body = { text: String(composer.input?.value || "") };
    if (composer.draftSessionId) body.sessionId = composer.draftSessionId;
    if (opts.keepalive) {
      noteOwnDraft(id);
      keepaliveJson("PUT", draftPath(id), body);
      return Promise.resolve();
    }
    return saveDraft(id, body);
  }

  function onComposerEdit(composer) {
    if (applyingComposer === composer) return;
    if (draftsApiMissing) {
      composer.userEdited = true;
      return;
    }
    const text = String(composer.input?.value || "");
    if (!composer.draftId && !text && !composer.pendingFiles.length) return;
    composer.userEdited = true;
    if (!ensureComposerDraft(composer)) return;
    composer.dirty = true;
    window.clearTimeout(composer.saveTimer);
    composer.saveTimer = window.setTimeout(() => {
      composer.saveTimer = 0;
      flushDraft(composer);
    }, DRAFT_SAVE_MS);
  }

  function flushAllDraftsKeepalive() {
    for (const composer of composers) flushDraft(composer, { keepalive: true });
  }

  /**
   * Clears the local composer and unbinds it. The draft stays on the server
   * (and in the sidebar) unless it was just sent.
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {{ flush?: boolean }} [opts]
   */
  function resetComposer(composer, opts = {}) {
    if (opts.flush !== false) flushDraft(composer);
    unbindComposerDraft(composer);
    clearComposerUi(composer);
  }

  /**
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {PendingFile} item
   */
  function composerHolding(item) {
    return composers.find((c) => c.pendingFiles.includes(item)) || null;
  }

  function dropFailedUpload(item, message) {
    const composer = composerHolding(item);
    if (composer) {
      composer.pendingFiles = composer.pendingFiles.filter((f) => f !== item);
      renderChips(composer);
    }
    if (item.removed) return;
    if (composer?.role === "thread") {
      appendBubble("assistant", message);
      setState("panel");
    } else {
      console.warn("[home-chat]", message);
    }
  }

  /**
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {string} draftId
   * @param {PendingFile} item
   */
  function startUpload(composer, draftId, item) {
    item.uploading = true;
    const draftSessionId = composer.draftSessionId;
    item.upload = (async () => {
      try {
        /** @type {Record<string, string>} */
        const headers = {
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(item.name),
          "X-File-Type": item.mimeType,
        };
        if (draftSessionId) headers["X-Session-Id"] = draftSessionId;
        const res = await window.YanMacApi.macFetch(draftPath(draftId, "/files"), {
          method: "POST",
          body: item.file,
          headers,
          timeoutMs: 300_000,
        });
        const data = await res.json().catch(() => null);
        item.uploading = false;
        if (isMissingRoute(res, data)) {
          markDraftsMissing();
          item.localOnly = true;
        } else if (!res.ok || !data?.file?.id) {
          dropFailedUpload(
            item,
            data?.error || `Could not upload “${item.name}” (${res.status}).`
          );
          return;
        } else {
          item.serverId = String(data.file.id);
          noteOwnDraft(draftId);
          if (data.draft) upsertLocalDraft(data.draft);
          for (const c of composers) {
            if (c.draftId === draftId) c.draftTouchedAt = Date.now();
          }
          if (item.removed) deleteDraftFile(draftId, item.serverId);
          else renderHistoryList();
        }
      } catch (err) {
        item.uploading = false;
        console.error("[home-chat] upload", err);
        dropFailedUpload(item, `Could not upload “${item.name}”. Is the Mac API running?`);
        return;
      }
      const holder = composerHolding(item);
      if (holder) renderChips(holder);
    })();
  }

  async function deleteDraftFile(draftId, fileId) {
    if (!draftId || !fileId || draftsApiMissing || !window.YanMacApi) return;
    try {
      const res = await window.YanMacApi.macFetch(
        draftPath(draftId, `/files/${encodeURIComponent(fileId)}`),
        { method: "DELETE", timeoutMs: 30_000 }
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) return;
      noteOwnDraft(draftId);
      if (data?.draft) upsertLocalDraft(data.draft);
      else removeLocalDraft(draftId);
      for (const composer of composers) {
        if (composer.draftId === draftId) composer.draftTouchedAt = Date.now();
      }
      renderHistoryList();
    } catch {
      /* ignore */
    }
  }

  function removePendingFile(composer, localId) {
    const item = composer.pendingFiles.find((f) => f.id === localId);
    if (!item) return;
    composer.pendingFiles = composer.pendingFiles.filter((f) => f !== item);
    item.removed = true;
    renderChips(composer);
    if (item.serverId && composer.draftId) deleteDraftFile(composer.draftId, item.serverId);
    // Still uploading: startUpload deletes it once the server id comes back.
  }

  /**
   * @param {ReturnType<typeof bindComposer>} composer
   * @param {FileList|File[]} list
   */
  function addFiles(composer, list) {
    const files = Array.from(list || []);
    let pendingTotal = composer.pendingFiles.reduce((n, p) => n + (p.size || 0), 0);
    /** @type {PendingFile[]} */
    const added = [];
    for (const file of files) {
      if (!file || !(file instanceof File)) continue;
      if (composer.pendingFiles.length >= MAX_FILES) break;
      if (file.size > MAX_FILE_BYTES) {
        if (composer.role === "thread") {
          appendBubble(
            "assistant",
            `“${file.name}” is too large (max 64MB per file).`
          );
          setState("panel");
        }
        continue;
      }
      if (pendingTotal + file.size > MAX_TOTAL_BYTES) {
        if (composer.role === "thread") {
          appendBubble(
            "assistant",
            `“${file.name}” would exceed 64MB total per message.`
          );
          setState("panel");
        }
        continue;
      }
      const dup = composer.pendingFiles.some(
        (p) => p.name === file.name && p.size === file.size
      );
      if (dup) continue;
      /** @type {PendingFile} */
      const item = {
        id: localFileId(),
        file,
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        serverId: "",
        uploading: false,
      };
      composer.userEdited = true;
      composer.pendingFiles.push(item);
      added.push(item);
      pendingTotal += file.size;
    }
    if (added.length && !draftsApiMissing && window.YanMacApi) {
      const draftId = ensureComposerDraft(composer);
      if (draftId) {
        for (const item of added) startUpload(composer, draftId, item);
      }
    }
    renderChips(composer);
  }

  /**
   * @param {File} file
   * @returns {Promise<{ name: string, mimeType: string, data: string }>}
   */
  function fileToAttachment(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const comma = result.indexOf(",");
        const data = comma >= 0 ? result.slice(comma + 1) : result;
        resolve({
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          data,
        });
      };
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(file);
    });
  }

  /** Glass re-init touches every glass box on the page. Mid-flight it drops frames, so it waits for the landing. */
  function refreshGlass() {
    if (flightBusy) {
      glassPending = true;
      return;
    }
    if (typeof window.reinitLiquidGlass === "function") {
      window.reinitLiquidGlass();
    }
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function widgetList(msg) {
    return Array.isArray(msg?.widgets) ? msg.widgets.filter(Boolean) : [];
  }

  /** @type {WeakMap<HTMLIFrameElement, object>} */
  const htmlIframeWidgets = new WeakMap();

  function resolvedIsDark() {
    return document.documentElement.getAttribute("data-resolved-theme") === "dark";
  }

  /**
   * @param {object} widget
   */
  function htmlForWidget(widget) {
    const darkHtml = String(widget?.htmlDark || "").trim();
    const lightHtml = String(widget?.htmlLight || widget?.html || "").trim();
    if (resolvedIsDark()) return darkHtml || lightHtml;
    return lightHtml || darkHtml;
  }

  /**
   * @param {string} inner
   */
  function htmlSrcdoc(inner) {
    const fg =
      getComputedStyle(document.documentElement).getPropertyValue("--fg").trim() ||
      (resolvedIsDark() ? "#E9EEF2" : "#14181D");
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;padding:0;background:transparent;color:${escapeHtml(
      fg
    )};font:15px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;overflow:hidden;border-radius:14px}body>*{border-radius:14px!important;overflow:hidden}img{max-width:100%;height:auto}a{color:inherit}</style></head><body>${
      inner
    }<script>function report(){try{parent.postMessage({type:'yl-widget-h',h:Math.max(document.body.scrollHeight,document.documentElement.scrollHeight)},'*')}catch(e){}}new ResizeObserver(report).observe(document.body);window.addEventListener('load',report);report();<\/script></body></html>`;
  }

  /**
   * @param {HTMLIFrameElement} iframe
   * @param {object} widget
   */
  function fillHtmlIframe(iframe, widget) {
    htmlIframeWidgets.set(iframe, widget);
    const inner = htmlForWidget(widget);
    const sig = `${resolvedIsDark() ? "d" : "l"}:${inner.length}:${inner.slice(0, 48)}:${inner.slice(-48)}`;
    if (iframe.dataset.htmlSig === sig) return;
    iframe.dataset.htmlSig = sig;
    iframe.srcdoc = htmlSrcdoc(inner);
  }

  function refreshHtmlWidgets() {
    if (!messagesEl) return;
    messagesEl.querySelectorAll("iframe.yan-chat-widget-html").forEach((iframe) => {
      const widget = htmlIframeWidgets.get(iframe);
      if (widget) fillHtmlIframe(iframe, widget);
    });
  }

  let htmlThemeWatch = false;
  function watchHtmlTheme() {
    if (htmlThemeWatch) return;
    htmlThemeWatch = true;
    new MutationObserver(() => refreshHtmlWidgets()).observe(
      document.documentElement,
      { attributes: true, attributeFilter: ["data-resolved-theme"] }
    );
  }

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.type !== "yl-widget-h" || !messagesEl) return;
    const iframes = messagesEl.querySelectorAll("iframe.yan-chat-widget-html");
    for (const iframe of iframes) {
      if (iframe.contentWindow === ev.source) {
        const h = Math.min(360, Math.max(80, Number(data.h) || 160));
        iframe.style.height = `${h}px`;
        break;
      }
    }
  });

  /**
   * @param {unknown} latRaw
   * @param {unknown} lngRaw
   * @returns {{ lat: number, lng: number } | null}
   */
  function parseLatLng(latRaw, lngRaw) {
    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat, lng };
  }

  /**
   * @param {object} widget
   * @param {object[]} widgets
   * @returns {{ lat: number, lng: number, title: string } | null}
   */
  function pinForPlace(widget, widgets) {
    const title = String(widget?.title || widget?.pinId || "Place");
    const own = parseLatLng(widget?.lat, widget?.lng);
    if (own) return { ...own, title };
    /** @type {{ id?: string, lat?: number, lng?: number, title?: string }[]} */
    const pins = [];
    for (const w of widgets || []) {
      if (String(w?.type || "").toLowerCase() !== "map") continue;
      if (Array.isArray(w.pins)) pins.push(...w.pins);
    }
    const key = String(widget?.pinId || widget?.id || "");
    const match =
      (key && pins.find((p) => String(p.id) === key)) ||
      pins.find((p) => String(p.title || "") === title);
    if (!match) return null;
    const coord = parseLatLng(match.lat, match.lng);
    if (!coord) return null;
    return { ...coord, title: String(match.title || title) };
  }

  /**
   * @param {{ lat: number, lng: number, title: string }} pin
   */
  function appleMapsWebUrl(pin) {
    const q = encodeURIComponent(pin.title || "Place");
    return `https://maps.apple.com/?q=${q}&sll=${pin.lat},${pin.lng}&z=16`;
  }

  /**
   * @param {object} widget
   * @param {string} filterId
   * @param {object[]} widgets
   */
  function renderWidgetCard(widget, filterId, widgets) {
    const type = String(widget.type || "").toLowerCase();
    const pin = type === "place" || type === "map" ? pinForPlace(widget, widgets) : null;
    const mapsUrl = pin ? appleMapsWebUrl(pin) : "";
    const card = document.createElement(mapsUrl ? "a" : "div");
    card.className = "yan-chat-widget";
    card.dataset.liquidGlass = "rounded";
    card.dataset.filterId = filterId;
    if (widget.id) card.dataset.widgetId = String(widget.id);
    if (widget.pinId) card.dataset.pinId = String(widget.pinId);
    if (mapsUrl) {
      card.href = mapsUrl;
      card.target = "_blank";
      card.rel = "noopener noreferrer";
      card.title = "Open in Apple Maps";
      card.setAttribute("aria-label", `Open ${pin.title} in Apple Maps`);
    }
    const clip = document.createElement("div");
    clip.className = "yan-chat-widget-clip";
    if (type === "image") {
      const url = String(widget.url || "");
      if (/^https:\/\//i.test(url)) {
        const img = document.createElement("img");
        img.className = "yan-chat-widget-img";
        img.src = url;
        img.alt = String(widget.alt || "Image");
        img.loading = "lazy";
        clip.appendChild(img);
      } else {
        clip.textContent = String(widget.alt || "Image unavailable");
      }
      card.appendChild(clip);
    } else if (type === "place" || type === "map") {
      const box = document.createElement("div");
      box.className = "yan-chat-place";
      const title = document.createElement("p");
      title.className = "yan-chat-place-title";
      title.textContent = String(widget.title || widget.pinId || "Place");
      box.appendChild(title);
      const sub = String(widget.subtitle || "").trim();
      if (sub) {
        const p = document.createElement("p");
        p.className = "yan-chat-place-sub";
        p.textContent = sub;
        box.appendChild(p);
      }
      const body = String(widget.body || "").trim();
      if (body && body !== sub) {
        const p = document.createElement("p");
        p.className = "yan-chat-place-body";
        p.textContent = body;
        box.appendChild(p);
      }
      card.appendChild(box);
    } else {
      const iframe = document.createElement("iframe");
      iframe.className = "yan-chat-widget-html";
      iframe.setAttribute(
        "sandbox",
        "allow-scripts allow-popups allow-popups-to-escape-sandbox"
      );
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.title = "Widget";
      clip.appendChild(iframe);
      card.appendChild(clip);
      fillHtmlIframe(iframe, widget);
      watchHtmlTheme();
    }
    return card;
  }

  function renderIosMapHint(filterId) {
    const el = document.createElement("div");
    el.className = "yan-chat-map-ios";
    el.dataset.liquidGlass = "rounded";
    el.dataset.filterId = filterId || "lg-home-map-ios";
    el.setAttribute("role", "note");
    el.innerHTML =
      '<svg class="yan-chat-map-ios-pin" viewBox="0 0 24 24" aria-hidden="true">' +
      '<path fill="currentColor" d="M12 2.4c-3.5 0-6.4 2.7-6.4 6.1 0 4.6 6.4 12.7 6.4 12.7s6.4-8.1 6.4-12.7c0-3.4-2.9-6.1-6.4-6.1zm0 8.4a2.3 2.3 0 1 1 0-4.6 2.3 2.3 0 0 1 0 4.6z"/>' +
      "</svg>" +
      "<span>View map on iOS</span>";
    return el;
  }

  function renderWidgetsRow(msg, msgIndex) {
    const widgets = widgetList(msg);
    if (!widgets.length) return null;
    const hasMap = widgets.some(
      (w) => String(w.type || "").toLowerCase() === "map"
    );
    const cards = widgets.filter(
      (w) => String(w.type || "").toLowerCase() !== "map"
    );
    const wrap = document.createElement("div");
    wrap.className = "yan-chat-widget-stack";
    if (hasMap) {
      const hint = document.createElement("div");
      hint.className = "yan-chat-map-ios-wrap";
      hint.appendChild(renderIosMapHint(`lg-home-map-ios-${msgIndex}`));
      wrap.appendChild(hint);
    }
    if (cards.length) {
      const row = document.createElement("div");
      row.className = "yan-chat-widgets";
      cards.forEach((w, i) => {
        row.appendChild(
          renderWidgetCard(w, `lg-home-widget-${msgIndex}-${i}`, widgets)
        );
      });
      wrap.appendChild(row);
    }
    return wrap.childElementCount ? wrap : null;
  }

  function state() {
    return root.dataset.state || "closed";
  }

  const CHAT_HISTORY_TZ = "America/Los_Angeles";

  // Building a formatter costs far more than using one, and the list asks for
  // every row's day on every refresh.
  const pacificDayFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: CHAT_HISTORY_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const pacificWeekdayFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: CHAT_HISTORY_TZ,
    weekday: "long",
  });
  const DAY_KEY_SLOT_MS = 15 * 60 * 1000;
  /** Day key per quarter hour. No time zone changes day inside one. */
  /** @type {Map<number, string>} */
  const pacificDayKeys = new Map();

  function pacificDateKey(date) {
    const slot = Math.floor(date.getTime() / DAY_KEY_SLOT_MS);
    const known = pacificDayKeys.get(slot);
    if (known) return known;
    const key = computePacificDateKey(date);
    if (pacificDayKeys.size > 4000) pacificDayKeys.clear();
    pacificDayKeys.set(slot, key);
    return key;
  }

  function computePacificDateKey(date) {
    const parts = pacificDayFormat.formatToParts(date);
    const pick = (type) => {
      const raw = parts.find((p) => p.type === type)?.value || "";
      const digits = raw.replace(/\D/g, "");
      return digits.padStart(type === "year" ? 4 : 2, "0");
    };
    return `${pick("year")}-${pick("month")}-${pick("day")}`;
  }

  function relativeChatAge(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const ms = now.getTime() - d.getTime();
    if (ms < 60 * 1000) return "now";
    const mins = Math.floor(ms / (60 * 1000));
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 48) return `${hours}h`;
    return "";
  }

  function chatHistoryGroup(iso, now = new Date()) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {
      return { key: "older", label: "Older", showAge: false };
    }
    const that = pacificDateKey(d);
    const today = pacificDateKey(now);
    if (that === today) return { key: "today", label: "Today", showAge: true };
    const thatNoon = Date.parse(`${that}T12:00:00.000Z`);
    const todayNoon = Date.parse(`${today}T12:00:00.000Z`);
    const diffDays = Math.round((todayNoon - thatNoon) / 86400000);
    if (diffDays === 1) {
      return { key: that, label: "Yesterday", showAge: false };
    }
    if (diffDays > 1 && diffDays < 7) {
      return {
        key: that,
        label: pacificWeekdayFormat.format(d),
        showAge: false,
      };
    }
    return { key: "older", label: "Older", showAge: false };
  }

  /**
   * @param {{ sessionId: string, title?: string, preview?: string, updated: string }[]} chats
   */
  function groupChatHistory(chats) {
    const now = new Date();
    /** @type {Map<string, { key: string, label: string, showAge: boolean, chats: typeof chats }>} */
    const byKey = new Map();
    /** @type {{ key: string, label: string, showAge: boolean, chats: typeof chats }[]} */
    const sections = [];
    for (const chat of chats || []) {
      const g = chatHistoryGroup(chat.updated, now);
      let sec = byKey.get(g.key);
      if (!sec) {
        sec = { key: g.key, label: g.label, showAge: g.showAge, chats: [] };
        byKey.set(g.key, sec);
        sections.push(sec);
      }
      sec.chats.push(chat);
    }
    return sections;
  }

  function chatDisplayTitle(chat) {
    const title = String(chat?.title || "").trim();
    if (title) return title;
    const preview = String(chat?.preview || "").trim();
    return preview || "Chat";
  }

  /** The prefixes the server puts on a title, from server/home-chat-history.js. */
  const TITLE_MODIFIERS = ["Scheduled", "Voice router", "Router", "Thread", "iMessage", "Teams", "Voice"];

  /**
   * Split a saved "Teams: Alex: Group Chat Rules" into its label "Alex Teams" and
   * the plain title. The name goes first, and either one can be missing.
   * A name counts only when it is the chat's saved starter, so "Physics: unit 3" stays whole.
   * @param {string} title
   * @param {string} [starter]
   * @returns {{ label: string, rest: string }}
   */
  function splitChatTitle(title, starter) {
    let rest = title;
    const take = (name) => {
      const after = rest.slice(name.length + 2).trim();
      if (!after) return "";
      const taken = rest.slice(0, name.length);
      rest = after;
      return taken;
    };
    const kind = TITLE_MODIFIERS.find((name) => rest.startsWith(`${name}: `));
    const platform = kind ? take(kind) : "";
    const named = starter && rest.toLowerCase().startsWith(`${starter.toLowerCase()}: `);
    const name = named ? take(starter) : "";
    return { label: [name, platform].filter(Boolean).join(" "), rest };
  }

  /** @param {Element} el @param {HistoryEntry} entry */
  function paintHistoryTitle(el, entry) {
    const { label, rest } = splitChatTitle(entry.title || "Chat", entry.starter);
    if (!label) {
      el.replaceChildren(rest);
      return;
    }
    const mark = document.createElement("span");
    mark.className = "yan-chat-history-modifier";
    mark.textContent = label;
    el.replaceChildren(mark, " ", rest);
  }

  function syncHistoryFrost() {
    root.classList.toggle("is-history", showingHistory);
  }

  function threadOpen() {
    return messages.length > 0 || sending;
  }

  function lengthPx(value) {
    const raw = String(value || "").trim();
    const n = parseFloat(raw);
    if (raw.endsWith("px") && Number.isFinite(n)) return n;
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;width:" + (raw || "0px");
    root.appendChild(probe);
    const w = probe.getBoundingClientRect().width;
    probe.remove();
    return w;
  }

  function wideEnough() {
    const circle = circlePx();
    const styles = getComputedStyle(root);
    const gap = parseFloat(styles.getPropertyValue("--chat-gap")) || 12;
    const pad = lengthPx(styles.getPropertyValue("--chat-pad"));
    const threadW = circle * 6;
    return window.innerWidth >= threadW * 1.5 + gap + pad * 2 - 1;
  }

  function hideHistory(opts = {}) {
    const wasShowing = showingHistory;
    showingHistory = false;
    historyPointerRow = null;
    if (opts.markVisibleRead && wasShowing && sessionId && !mainBusy) {
      markChatRead(sessionId);
    }
    syncLayout();
  }

  async function showHistory(opts = {}) {
    showThread = false;
    showingHistory = true;
    if (historyEl && !historyEl.childElementCount) {
      historyEl.innerHTML = "";
      const loading = document.createElement("p");
      loading.className = "yan-chat-history-empty";
      loading.textContent = "Loading…";
      historyEl.appendChild(loading);
    }
    setState("panel", {
      skipFocus: !opts.focus,
      focusComposer: opts.focus ? historyComposer : null,
    });
    await renderHistory();
  }

  function toggleHistory() {
    if (root.classList.contains("is-dual")) return;
    if (showThread && !wideEnough()) {
      closeThreadPanel();
      return;
    }
    if (!showThread && threadOpen()) {
      showThread = true;
      if (!wideEnough()) showingHistory = false;
      setState("panel", { focusComposer: threadComposer });
      return;
    }
    showHistory();
  }

  function draftDisplayTitle(draft) {
    const title = String(draft?.title || "").trim();
    if (title) return title;
    const text = String(draft?.text || "").trim().split("\n")[0];
    if (text) return text.slice(0, 80);
    const file = Array.isArray(draft?.files) ? draft.files[0] : null;
    return file?.name ? String(file.name) : "Draft";
  }

  /**
   * @typedef {{ key: string, title: string, starter?: string, updated: string, sessionId: string, draftId: string,
   *   working: boolean, asks?: boolean, unread: boolean, pending: boolean, draft: boolean }} HistoryEntry
   */

  /** Chats, new-chat drafts, and local pending sends, newest first. */
  function historyEntries() {
    /** @type {Map<string, HistoryEntry>} */
    const byKey = new Map();
    for (const d of lastDrafts) {
      if (!validDraft(d) || d.sessionId) continue;
      const key = `d:${d.id}`;
      byKey.set(key, {
        key,
        title: draftDisplayTitle(d),
        updated: String(d.updated || d.created || ""),
        sessionId: "",
        draftId: String(d.id),
        working: false,
        unread: false,
        pending: false,
        draft: true,
      });
    }
    for (const chat of lastChats) {
      const sid = String(chat?.sessionId || "");
      if (!sid) continue;
      const key = `s:${sid}`;
      byKey.set(key, {
        key,
        title: chatDisplayTitle(chat),
        starter: chat.title ? String(chat.starter || "") : "",
        updated: String(chat.updated || ""),
        sessionId: sid,
        draftId: "",
        working: Boolean(chat.working) || (sending && sid === sessionId),
        asks: Boolean(chat.needsAnswer),
        unread: Boolean(chat.unread),
        pending: false,
        draft: false,
      });
    }
    for (const p of pendingRows.values()) {
      const prev = byKey.get(p.key);
      if (p.draftId) byKey.delete(`d:${p.draftId}`);
      const sid = p.sessionId || prev?.sessionId || "";
      byKey.set(p.key, {
        key: p.key,
        title: (prev && !prev.draft && prev.title) || p.title,
        starter: prev?.starter || "",
        updated: p.updated,
        sessionId: sid,
        draftId: sid ? "" : p.draftId,
        working: Boolean(prev?.working) || (Boolean(sid) && sending && sid === sessionId),
        asks: Boolean(prev?.asks),
        unread: Boolean(prev?.unread),
        pending: p.pending,
        draft: false,
      });
    }
    return [...byKey.values()].sort(
      (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0)
    );
  }

  /**
   * Row identity for the history list: ids, titles, and day group only. Row
   * state and age are patched in place so a running agent (which rewrites
   * the transcript every bubble) does not rebuild the DOM under the pointer.
   * @param {HistoryEntry[]} entries
   */
  function historyRowsKey(entries) {
    const now = new Date();
    return `rows:${entries
      .map((e) => `${e.key}\0${e.title}\0${e.starter || ""}\0${chatHistoryGroup(e.updated, now).key}`)
      .join("\n")}`;
  }

  function setBeam(el, on) {
    if (!el) return;
    let ring = el.querySelector(":scope > .yl-beam-ring");
    if (on) {
      window.clearTimeout(el._ylBeamFade);
      el.classList.remove("is-beam-fading");
      if (el.classList.contains("is-beaming")) return;
      if (!ring) {
        ring = document.createElement("span");
        ring.className = "yl-beam-ring";
        ring.setAttribute("aria-hidden", "true");
        const bloom = document.createElement("span");
        bloom.className = "yl-beam-bloom";
        ring.appendChild(bloom);
        el.appendChild(ring);
        void ring.offsetWidth;
      }
      el.classList.add("is-beaming");
      return;
    }
    if (!el.classList.contains("is-beaming")) return;
    el.classList.remove("is-beaming");
    el.classList.add("is-beam-fading");
    el._ylBeamFade = window.setTimeout(() => el.classList.remove("is-beam-fading"), 650);
  }

  /**
   * One state per row, highest first: working > asks > unread > pending > draft.
   * @param {HTMLElement} row
   * @param {HistoryEntry} entry
   */
  function applyRowState(row, entry) {
    const sig = [
      entry.working ? 1 : 0,
      entry.asks ? 1 : 0,
      entry.unread ? 1 : 0,
      entry.pending ? 1 : 0,
      entry.draft ? 1 : 0,
      entry.sessionId,
      entry.draftId,
      entry.title,
      entry.starter || "",
    ].join("\0");
    if (row._ylRowSig === sig) return;
    row._ylRowSig = sig;
    const working = entry.working;
    const asks = !working && Boolean(entry.asks);
    const unread = !working && !asks && entry.unread;
    const pending = !working && !asks && !unread && entry.pending;
    const draft = !working && !asks && !unread && !pending && entry.draft;
    row.classList.toggle("is-working", working);
    row.classList.toggle("is-asking", asks);
    const mark = row.querySelector(".yan-chat-history-asks");
    if (!asks) mark?.remove();
    else if (!mark) {
      const word = document.createElement("span");
      word.className = "yan-chat-history-asks";
      word.textContent = "Needs answer";
      row.querySelector(".yan-chat-history-title")?.after(word);
    }
    row.classList.toggle("is-unread", unread);
    row.classList.toggle("is-pending", pending);
    row.classList.toggle("is-draft", draft);
    setBeam(row, working);
    if (entry.sessionId) {
      row.dataset.sessionId = entry.sessionId;
      delete row.dataset.draftId;
    } else if (entry.draftId) {
      row.dataset.draftId = entry.draftId;
      delete row.dataset.sessionId;
    }
    if (entry.pending) row.dataset.pending = "1";
    else delete row.dataset.pending;
    const { label, rest } = splitChatTitle(entry.title || "Chat", entry.starter);
    const suffix = working
      ? ", working"
      : asks
        ? ", needs an answer"
      : unread
        ? ", unread"
        : pending
          ? ", sending"
          : draft
            ? ", draft"
            : "";
    row.setAttribute("aria-label", `${label ? `${label}, ` : ""}${rest}${suffix}`);
  }

  /** @param {HistoryEntry} entry */
  function buildHistoryRow(entry, showAge) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "yan-chat-history-row";
    btn.dataset.rowKey = entry.key;
    const title = document.createElement("span");
    title.className = "yan-chat-history-title";
    paintHistoryTitle(title, entry);
    btn.appendChild(title);
    if (showAge) {
      const age = document.createElement("span");
      age.className = "yan-chat-history-age";
      age.textContent = relativeChatAge(entry.updated);
      btn.appendChild(age);
    }
    applyRowState(btn, entry);
    return btn;
  }

  /** @param {HistoryEntry[]} entries */
  function patchHistoryRows(entries) {
    if (!historyEl) return;
    const now = new Date();
    /** @type {Map<string, HTMLElement>} */
    const rows = new Map();
    for (const row of historyEl.querySelectorAll(".yan-chat-history-row")) {
      const key = row.dataset.rowKey || "";
      if (key && !rows.has(key)) rows.set(key, row);
    }
    for (const entry of entries) {
      const row = rows.get(entry.key);
      if (!row) continue;
      const age = row.querySelector(".yan-chat-history-age");
      if (age) {
        const text = relativeChatAge(entry.updated, now);
        if (age.textContent !== text) age.textContent = text;
      }
      applyRowState(row, entry);
    }
  }

  /** A pending send's row changes key once accepted. Keep the same button so it does not flash. */
  function renameHistoryRow(fromKey, toKey) {
    if (!historyEl || !fromKey || !toKey || fromKey === toKey) return;
    const sel = (k) => `.yan-chat-history-row[data-row-key="${CSS.escape(k)}"]`;
    if (historyEl.querySelector(sel(toKey))) return;
    const row = historyEl.querySelector(sel(fromKey));
    if (row) row.dataset.rowKey = toKey;
  }

  /** Reuse a row button for a new section or title. */
  function updateHistoryRow(row, entry, showAge) {
    const title = row.querySelector(".yan-chat-history-title");
    if (title) paintHistoryTitle(title, entry);
    let age = row.querySelector(".yan-chat-history-age");
    if (showAge && !age) {
      age = document.createElement("span");
      age.className = "yan-chat-history-age";
      row.appendChild(age);
    } else if (!showAge && age) {
      age.remove();
      age = null;
    }
    if (age) age.textContent = relativeChatAge(entry.updated);
    applyRowState(row, entry);
  }

  /**
   * Paint the sidebar from the cached lists. Rows and sections are reused by
   * key and only moved when their order changes, so beams keep spinning and
   * nothing flashes when a title lands or a pending row is accepted.
   */
  function renderHistoryList() {
    syncTabIcon();
    if (!historyEl) return;
    if (!historyShowing()) {
      // Up to 500 rows nobody can see. syncLayout paints them on show.
      historyDirty = true;
      return;
    }
    historyDirty = false;
    const entries = historyEntries();
    if (!historyLoaded && !entries.length) return;
    const nextKey = historyRowsKey(entries);
    if (nextKey === historyStructureKey) {
      patchHistoryRows(entries);
      markCurrentHistoryRow();
      return;
    }
    historyStructureKey = nextKey;
    if (!entries.length) {
      historyEl.innerHTML = "";
      const empty = document.createElement("p");
      empty.className = "yan-chat-history-empty";
      empty.textContent = "No past chats yet.";
      historyEl.appendChild(empty);
      return;
    }
    historyEl.querySelectorAll(":scope > .yan-chat-history-empty").forEach((el) => el.remove());

    /** @type {Map<string, HTMLElement>} */
    const rowPool = new Map();
    historyEl.querySelectorAll(".yan-chat-history-row").forEach((row) => {
      const key = row.dataset.rowKey || "";
      if (key && !rowPool.has(key)) rowPool.set(key, /** @type {HTMLElement} */ (row));
      else row.remove();
    });
    /** @type {Map<string, HTMLElement>} */
    const sectionPool = new Map();
    historyEl.querySelectorAll(":scope > .yan-chat-history-section").forEach((sec) => {
      const key = sec.dataset.sectionKey || "";
      if (key && !sectionPool.has(key)) sectionPool.set(key, /** @type {HTMLElement} */ (sec));
      else sec.remove();
    });

    let prevSection = null;
    for (const section of groupChatHistory(entries)) {
      let wrap = sectionPool.get(section.key);
      let label;
      if (wrap) {
        sectionPool.delete(section.key);
        label = wrap.querySelector(":scope > .yan-chat-history-label");
      } else {
        wrap = document.createElement("section");
        wrap.className = "yan-chat-history-section";
        wrap.dataset.sectionKey = section.key;
        label = document.createElement("h2");
        label.className = "yan-chat-history-label";
        wrap.appendChild(label);
      }
      if (label && label.textContent !== section.label) label.textContent = section.label;
      const wantAfter = prevSection ? prevSection.nextSibling : historyEl.firstChild;
      if (wantAfter !== wrap) historyEl.insertBefore(wrap, wantAfter);
      prevSection = wrap;

      let anchor = label;
      for (const entry of section.chats) {
        let row = rowPool.get(entry.key);
        if (row) {
          rowPool.delete(entry.key);
          updateHistoryRow(row, entry, section.showAge);
        } else {
          row = buildHistoryRow(entry, section.showAge);
        }
        const want = anchor ? anchor.nextSibling : wrap.firstChild;
        if (want !== row) wrap.insertBefore(row, want);
        anchor = row;
      }
      while (anchor && anchor.nextSibling) anchor.nextSibling.remove();
    }
    for (const row of rowPool.values()) row.remove();
    for (const sec of sectionPool.values()) sec.remove();
    while (prevSection && prevSection.nextSibling) prevSection.nextSibling.remove();
    markCurrentHistoryRow();
  }

  function historyShowing() {
    return state() === "panel" && !historyCol.hidden;
  }

  function anyChatWorking() {
    return sending || lastChats.some((c) => c && c.working);
  }

  /** The session ended, here or in another tab, so the list says nothing new. */
  let signedOut = false;

  /** The browser tab says what the list says, also while the tab is hidden. */
  function syncTabIcon() {
    if (signedOut) {
      window.YLTabIcon?.set({ working: false, unread: false });
      return;
    }
    // A hidden tab leaves `sending` on when its run ends. The chat's row knows better.
    const listed =
      document.visibilityState === "hidden" &&
      lastChats.some((c) => c && c.sessionId === rootOf(sessionId));
    window.YLTabIcon?.set({
      working: (sending && !listed) || lastChats.some((c) => c && c.working),
      unread: lastChats.some((c) => c && (c.unread || c.needsAnswer) && !c.working),
    });
  }

  // Loaded here, so every page with the chat has the icon.
  const tabIcon = document.createElement("script");
  tabIcon.src = "/js/chat-tab-icon.js?v=3";
  tabIcon.onload = syncTabIcon;
  document.head.append(tabIcon);

  /** Thread panel beams while the viewed chat runs; the closed circle beams for any run. */
  function syncBeams() {
    syncTabIcon();
    const closed = state() === "closed";
    setBeam(threadComposer.panel, sending && !closed);
    setBeam(historyComposer.pill, closed && anyChatWorking());
    // Open or closed: a row that stops working must stop beaming without an SSE event.
    // A sync stream says so itself, so there this is only a slow backstop.
    const poll = lastChats.some((c) => c && c.working);
    if (!poll) {
      window.clearTimeout(launcherTimer);
      launcherTimer = 0;
    } else if (!launcherTimer) {
      launcherTimer = window.setTimeout(() => {
        launcherTimer = 0;
        // Hidden tabs skip it; resyncChat runs when the tab comes back.
        if (document.visibilityState === "hidden") return;
        if (streamHealthy() && Date.now() - lastListAt < SAFE_POLL_MS) {
          syncBeams();
          return;
        }
        refreshChats().catch(() => {});
      }, LAUNCHER_POLL_MS);
    }
  }

  /** Pull remote draft edits into idle composers; last write wins by `updated`. */
  function syncComposersFromDrafts(fetchStartedAt) {
    for (const composer of composers) {
      const blocked = draftIsBlocked(composer.draftId);
      // A send already took this text. Wipe a refill even if the field is focused.
      if (blocked && !composer.userEdited) {
        unbindComposerDraft(composer);
        clearComposerUi(composer);
        continue;
      }
      if (composerBusy(composer)) continue;
      if (composer.draftTouchedAt > fetchStartedAt) continue;
      if (composer.draftId) {
        if (blocked) continue;
        const remote = lastDrafts.find((d) => d.id === composer.draftId);
        if (!remote) {
          // Sent or cleared on another device.
          unbindComposerDraft(composer);
          clearComposerUi(composer);
          continue;
        }
        const remoteAt = Date.parse(remote.updated || "") || 0;
        const localAt = Date.parse(composer.draftUpdated || "") || 0;
        if (remoteAt > localAt) applyDraftToComposer(composer, remote);
        continue;
      }
      if (composer.role !== "thread" || !sessionId) continue;
      if (String(composer.input?.value || "") || composer.pendingFiles.length) continue;
      const saved = lastDrafts.find((d) => d.id === `s-${sessionId}`);
      if (saved && !draftIsBlocked(saved.id)) applyDraftToComposer(composer, saved);
    }
  }

  /** Drop pending rows once GET chats lists their session. */
  function prunePendingRows() {
    const known = new Set(lastChats.map((c) => String(c?.sessionId || "")));
    for (const [id, p] of pendingRows) {
      if (!p.pending && p.sessionId && known.has(p.sessionId)) pendingRows.delete(id);
    }
  }

  /** One GET /agent/chats at a time. Calls during it share it and ask for one more after. */
  function refreshChats() {
    if (chatsInflight) {
      chatsAgain = true;
      return chatsInflight;
    }
    chatsInflight = refreshChatsOnce().finally(() => {
      chatsInflight = null;
      if (chatsAgain) {
        chatsAgain = false;
        refreshChats().catch(() => {});
      }
    });
    return chatsInflight;
  }

  /**
   * Show the server's copy of the list. Rows are copied, because this page
   * marks its own as read or working before the server says so.
   * @param {number} startedAt when what the copy now holds was asked for. 0: a saved copy
   */
  function applyListCopy(startedAt) {
    if (startedAt) {
      listIsSaved = false;
      signedOut = false;
    }
    const before = lastChats;
    lastChats = [...listCopy.rows.values()]
      .map((row) => ({ ...row }))
      .sort(
        (a, b) =>
          (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0) ||
          (String(a.sessionId) < String(b.sessionId) ? -1 : 1)
      );
    const now = Date.now();
    for (const chat of lastChats) {
      const sid = String(chat.sessionId || "");
      const seen = agentEvents.get(sid);
      if (seen && seen.at > startedAt && seen.status === "running") chat.working = true;
      if (now - (readMarks.get(sid) || 0) < READ_MARK_MS) chat.unread = false;
      // Only the server knows what runs now.
      if (listIsSaved) chat.working = false;
    }
    if (listIsSaved) {
      lastDrafts = [];
      renderHistoryList();
      return;
    }
    lastListAt = now;
    lastDrafts = listCopy.drafts.filter((d) => validDraft(d) && !draftIsBlocked(d.id));
    syncComposersFromDrafts(startedAt);
    historyLoaded = true;
    openOwnStream();
    prunePendingRows();
    renderHistoryList();
    syncBeams();
    // The open chat is gone from the list: deleted, or only hidden. A read tells.
    if (
      sessionId &&
      document.visibilityState !== "hidden" &&
      before.some((c) => c.sessionId === sessionId) &&
      !listCopy.rows.has(sessionId)
    ) {
      pollState().catch(() => {});
    }
    saveCopySoon("");
  }

  async function refreshChatsOnce() {
    if (!window.YanMacApi) return;
    const fetchGen = ++historyFetchGen;
    const startedAt = Date.now();
    try {
      const res = await window.YanMacApi.macFetch(
        `${API}/agent/chats?since=${encodeURIComponent(listCopy.cursor)}`,
        { method: "GET", timeoutMs: 30_000 }
      );
      const data = await res.json().catch(() => ({}));
      if (fetchGen !== historyFetchGen) return;
      if (!res.ok) throw new Error(data.error || `chats failed (${res.status})`);
      syncCore.mergeList(listCopy, data);
      applyListCopy(startedAt);
    } catch (err) {
      if (err?.status === 401) signedOut = true;
      if (fetchGen !== historyFetchGen || !historyEl) return;
      syncBeams();
      if (historyLoaded || lastChats.length) return;
      historyStructureKey = "";
      if (!showingHistory) return;
      historyEl.innerHTML = "";
      const empty = document.createElement("p");
      empty.className = "yan-chat-history-empty";
      empty.textContent = "Could not load past chats.";
      historyEl.appendChild(empty);
    }
  }

  /** Showing the list asks again only when the copy here may be old. */
  async function renderHistory() {
    if (historyLoaded && syncLive()) return;
    if (historyLoaded && streamHealthy() && Date.now() - lastListAt < LAUNCHER_POLL_MS) return;
    await refreshChats();
  }

  function noteRead(sid) {
    const now = Date.now();
    for (const [key, at] of readMarks) if (now - at > READ_MARK_MS) readMarks.delete(key);
    readMarks.set(sid, now);
  }

  async function markChatRead(sid) {
    const id = String(sid || "").trim();
    if (!id || !window.YanMacApi) return;
    noteRead(id);
    try {
      await window.YanMacApi.macFetch(`${API}/agent/read`, {
        method: "POST",
        json: { sessionId: id },
        timeoutMs: 15_000,
      });
    } catch {
      /* ignore */
    }
  }

  /** Waits between tries to open a chat while the Mac does not answer. */
  const OPEN_RETRY_MS = [1500, 4000];

  async function openHistoryChat(sid, opts) {
    const id = String(sid || "").trim();
    if (!id) return;
    showThread = true;
    if (wideEnough()) showingHistory = true;
    else hideHistory();
    bootResumeDone = true;
    const alreadyOpen = id === sessionId;
    // POST /agent/resume below marks the chat read itself.
    if (alreadyOpen && !parentOf(id)) markChatRead(id);
    else noteRead(id);
    const listed = lastChats.find((c) => c && c.sessionId === id);
    if (listed) listed.unread = false;
    if (!alreadyOpen) {
      closeModelBoards();
      startingChoice = null;
      resetComposer(threadComposer);
      // Switch the view now. The old thread and its orb must not linger while
      // resume runs, and a stopped poll must not leave the orb spinning.
      viewGen += 1;
      stopPolling();
      sessionId = id;
      clearWork();
      messages = localMessages(chatCopies.get(id)?.rows || []);
      // A message still on its way to this chat is not in the server's copy.
      for (const send of liveSends) if (send.sid === id) messages.push(send.msg);
      clearMessagesDom();
      renderMessagesDom({ forceScroll: true });
      renderHistoryList();
    }
    setState("panel", { focusComposer: threadComposer });
    if (alreadyOpen && workerSyncs) pollState().catch(() => {});
    if (alreadyOpen || !window.YanMacApi) return;
    // Another device may have changed this chat's model since it was last open.
    loadModelOptions(id);
    const gen = viewGen;
    for (let attempt = 0; ; attempt += 1) {
      let status = 0;
      try {
        const rev = revOf(id);
        const res = await window.YanMacApi.macFetch(`${API}/agent/resume`, {
          method: "POST",
          json: { sessionId: id, rev },
          timeoutMs: 120_000,
        });
        status = res.status;
        const data = await res.json().catch(() => ({}));
        if (gen !== viewGen) {
          if (res.ok && data.sessionId === id) takeChatReply(id, data, rev);
          return;
        }
        if (!res.ok || !data.sessionId) {
          throw new Error(data.error || `resume failed (${res.status})`);
        }
        stateEpoch += 1;
        lastStateAt = Date.now();
        const fits = takeChatReply(id, data, rev);
        if (fits) showCopy();
        noteCold(id, data);
        preferPanel = true;
        persistLocal();
        restoreSessionDraft();
        if (state() !== "panel") setState("panel", { focusComposer: threadComposer });
        if (fits) readMissed(id);
        else pollState().catch(() => {});
        if (!streamHealthy()) refreshChats().catch(() => {});
        return;
      } catch (err) {
        if (gen !== viewGen) return;
        console.error("[home-chat] resume", err);
        if (opts?.quiet) {
          // Boot deep link retries; it must not look already open.
          if (sessionId === id && !messages.length) sessionId = null;
          throw err;
        }
        const gone = status === 403 || status === 404;
        if (gone) {
          dropCopy(id);
          messages = [];
          clearMessagesDom();
          refreshChats().catch(() => {});
        } else if (attempt < OPEN_RETRY_MS.length && (status === 0 || status >= 502)) {
          // The Mac is restarting. What this device has stays on screen meanwhile.
          await new Promise((r) => window.setTimeout(r, OPEN_RETRY_MS[attempt]));
          if (gen !== viewGen) return;
          continue;
        }
        appendBubble(
          "assistant",
          "Could not open that chat. Is the Mac API running?"
        );
        setState("panel");
        return;
      }
    }
  }

  /** Put a saved `s-<sessionId>` draft back into an empty thread composer. */
  function restoreSessionDraft() {
    const composer = threadComposer;
    if (!sessionId || composer.draftId) return;
    if (String(composer.input?.value || "") || composer.pendingFiles.length) return;
    const saved = lastDrafts.find((d) => d.id === `s-${sessionId}`);
    if (saved && !draftIsBlocked(saved.id)) applyDraftToComposer(composer, saved);
  }

  /** Leave the current thread view without stopping its run. */
  function detachThreadView() {
    bootResumeDone = true;
    viewGen += 1;
    stopPolling();
    sessionId = null;
    startingChoice = null;
    messages = [];
    clearWork();
    clearMessagesDom();
    persistLocal();
  }

  /** Open a new-chat draft: empty thread, its text and files in the composer. */
  function openDraft(id) {
    const draft = lastDrafts.find((d) => d.id === id);
    if (!draft) return;
    if (threadComposer.draftId !== id) {
      if (messages.length || sending || sessionId) detachThreadView();
      resetComposer(threadComposer);
      if (historyComposer.draftId === id) {
        // Same draft is live in the new-chat composer: move it over as is.
        const from = historyComposer;
        const dirty = from.dirty || Boolean(from.saveTimer);
        threadComposer.draftId = from.draftId;
        threadComposer.draftSessionId = from.draftSessionId;
        threadComposer.draftUpdated = from.draftUpdated;
        threadComposer.draftTouchedAt = from.draftTouchedAt;
        if (threadComposer.input) threadComposer.input.value = String(from.input?.value || "");
        threadComposer.pendingFiles = from.pendingFiles;
        from.pendingFiles = [];
        unbindComposerDraft(from);
        clearComposerUi(from);
        renderChips(threadComposer);
        syncComposerSize(threadComposer);
        if (dirty) onComposerEdit(threadComposer);
      } else {
        applyDraftToComposer(threadComposer, draft);
      }
    }
    showThread = true;
    if (wideEnough()) showingHistory = true;
    else hideHistory();
    setState("panel", { focusComposer: threadComposer });
    renderHistoryList();
  }

  function showPendingThread() {
    showThread = true;
    if (wideEnough()) showingHistory = true;
    else hideHistory();
    setState("panel", { focusComposer: threadComposer });
  }

  const COMPOSER_MAX_LINES = 8;
  let composerGlassTimer = 0;
  let layoutDual = false;

  function cssPx(el, name) {
    const raw = String(getComputedStyle(el).getPropertyValue(name) || "").trim();
    const n = parseFloat(raw);
    if (Number.isFinite(n) && !/rem|em/.test(raw)) return n;
    const nested = raw.match(/^var\(\s*(--[\w-]+)/);
    if (nested) return cssPx(el, nested[1]);
    return lengthPx(raw);
  }

  function circlePx() {
    return cssPx(root, "--chat-circle") || cssPx(root, "--corner-orb") || 80;
  }

  function desktopEnterSends() {
    return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  }

  /** Count wrapped + hard-break lines without reading textarea.scrollHeight (flex min-height lies). */
  function composerLineCount(input) {
    const text = String(input?.value || "");
    const parts = text.split("\n");
    const width = Math.max(0, input?.clientWidth || input?.offsetWidth || 0);
    if (!input || width < 8) return Math.max(1, parts.length);
    const cs = getComputedStyle(input);
    const canvas =
      composerLineCount._c || (composerLineCount._c = document.createElement("canvas"));
    const ctx = canvas.getContext("2d");
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    let lines = 0;
    for (const part of parts) {
      if (!part) {
        lines += 1;
        continue;
      }
      const w = ctx.measureText(part).width;
      lines += Math.max(1, Math.ceil(w / width));
    }
    return Math.max(1, lines);
  }

  function bumpComposerGlass() {
    window.clearTimeout(composerGlassTimer);
    composerGlassTimer = window.setTimeout(() => {
      if (typeof window.reinitLiquidGlass === "function") {
        window.reinitLiquidGlass();
      }
    }, 90);
  }

  function markCurrentHistoryRow() {
    if (!historyEl) return;
    const viewedDraft = !sessionId && showThread ? threadComposer.draftId : null;
    // A subagent has no row, so the chat it works for stays marked.
    const listed = rootOf(sessionId);
    historyEl.querySelectorAll(".yan-chat-history-row").forEach((row) => {
      const on = sessionId
        ? row.dataset.sessionId === listed
        : Boolean(viewedDraft) && row.dataset.draftId === viewedDraft;
      row.classList.toggle("is-current", on);
      if (on) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    });
  }

  const threadLabel = threadComposer.panel?.getAttribute("aria-label") || "";

  /** In a subagent's thread the X is an arrow back to the chat it works for. */
  function syncBack() {
    const above = parentOf(sessionId);
    const inside = Boolean(above);
    root.classList.toggle("is-subagent", inside);
    closeThreadBtns.forEach((btn) => {
      if (inside && !btn.querySelector(".yan-chat-back")) {
        btn.insertAdjacentHTML(
          "beforeend",
          '<svg class="yan-chat-back" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.8 5.2L8 12l6.8 6.8"/></svg>'
        );
      }
      btn.setAttribute(
        "aria-label",
        inside ? (parentOf(above) ? "Back to the subagent above" : "Back to main chat") : layoutDual ? "Hide this chat" : "Close this chat"
      );
    });
    const title = inside ? chatCopies.get(sessionId)?.title || "" : "";
    threadComposer.panel?.setAttribute("aria-label", inside ? `Subagent: ${title || "working"}` : threadLabel);
  }

  /** @param {string} sid @param {string} [from] the chat the subagent works for */
  function openSubagent(sid, from = sessionId || "") {
    if (!sid || !from || sid === from) return;
    openedFrom.set(sid, from);
    openRelated(sid);
  }

  function openRelated(sid) {
    openHistoryChat(sid);
    // Live events kept this copy up to date, so its boxes need not wait for the answer.
    if (syncLive()) showCopy();
  }

  /** @returns {boolean} false when this is no subagent's thread */
  function backToParent() {
    const up = showThread && state() === "panel" ? parentOf(sessionId) : "";
    if (!up) return false;
    openRelated(up);
    return true;
  }

  function syncLayout() {
    const open = state() !== "closed";
    const panelOn = state() === "panel";
    const dual = open && panelOn && showThread && wideEnough();
    const wasDual = layoutDual;
    if (dual) showingHistory = true;
    else if (wasDual && showThread && open) showingHistory = false;
    layoutDual = dual;
    root.classList.toggle("is-dual", dual);
    syncBack();
    if (dual && !wasDual) renderHistory().catch(() => {});
    syncHistoryFrost();

    const showThreadCol = open && panelOn && showThread;
    const showHistoryCol = !showThreadCol || dual;
    historyCol.hidden = !showHistoryCol;
    threadCol.hidden = !showThreadCol;

    for (const composer of composers) {
      const showCol = composer.role === "history" ? showHistoryCol : showThreadCol;
      const showPanel = panelOn && showCol;
      if (composer.panel) {
        composer.panel.hidden = !showPanel;
        composer.panel.setAttribute("aria-hidden", showPanel ? "false" : "true");
      }
      if (composer.pill) {
        composer.pill._lgMagClamp = open && showCol;
        if (!open || !showCol) releaseChatMagnetic(composer.pill);
      }
      if (!showPanel && composer.panel) releaseChatMagnetic(composer.panel);
      if (composer.input) composer.input.tabIndex = open && showCol ? 0 : -1;
    }
    if (!panelOn) {
      closeAllBtns.forEach(releaseChatMagnetic);
      closeThreadBtns.forEach(releaseChatMagnetic);
    }
    if (historyDirty && historyShowing()) renderHistoryList();
    else markCurrentHistoryRow();
    syncModelPickers();
    if (open) wantModelOptions();
  }

  /** Grow the liquid-glass pill with wrapped / multiline text. Same corner radius. */
  function syncOneComposer(composer) {
    const input = composer.input;
    const column = composer.column;
    if (!input || !column) return;
    const filled =
      state() !== "closed" && !column.hidden && Boolean(String(input.value || "").length);
    column.classList.toggle("has-input-text", filled);
    const circle = circlePx();
    const closed = state() === "closed" || column.hidden;
    const radius = closed
      ? Math.round(circle / 2)
      : Math.round(cssPx(root, "--chat-panel-radius") || circle / 2);
    if (composer.pill) composer.pill.setAttribute("data-lg-radius", String(radius));

    if (closed) {
      input.style.height = "";
      input.style.overflowY = "hidden";
      column.classList.remove("is-composer-tall");
      if (composer.lastPillH !== 0) {
        composer.lastPillH = 0;
        column.style.setProperty("--pill-h", `${Math.round(circle)}px`);
      }
      return;
    }

    const cs = getComputedStyle(input);
    let lineH = parseFloat(cs.lineHeight);
    if (!Number.isFinite(lineH) || lineH < 8) {
      lineH = (parseFloat(cs.fontSize) || 16) * 1.35;
    }
    const lines = composerLineCount(input);
    const fromClosed = composer.lastPillH === 0;

    if (lines <= 1) {
      input.style.height = "";
      input.style.overflowY = "hidden";
      column.classList.remove("is-composer-tall");
      const changed = composer.lastPillH !== circle;
      composer.lastPillH = circle;
      column.style.setProperty("--pill-h", `${Math.round(circle)}px`);
      if (changed && !fromClosed) bumpComposerGlass();
      return;
    }

    const nextH = Math.min(lines, COMPOSER_MAX_LINES) * lineH;
    input.style.height = `${nextH}px`;
    input.style.overflowY = lines > COMPOSER_MAX_LINES ? "auto" : "hidden";

    /* Count the tall inset before the class is on, so the pill grows
       before the text meets the corner instead of after. */
    const padY = cssPx(root, "--composer-pad-y") || lengthPx("1.25rem");
    const formPad = padY * 2;
    const pillH = Math.max(circle, Math.ceil(nextH + formPad));
    column.classList.toggle("is-composer-tall", pillH > circle + 4);
    if (Math.abs(pillH - composer.lastPillH) > 0.5) {
      composer.lastPillH = pillH;
      column.style.setProperty("--pill-h", `${pillH}px`);
      if (!fromClosed) bumpComposerGlass();
    }
  }

  function syncComposerSize(only) {
    const list = only ? [only] : composers;
    for (const composer of list) syncOneComposer(composer);
  }

  function releaseChatMagnetic(el) {
    if (!el) return;
    el._mx = 0;
    el._my = 0;
    el._lgAlong = 1;
    el._lgPerp = 1;
    el._lgRot = 0;
    el._lgPress = 1;
    el.style.transform = "";
    if (el._lgRider) el._lgRider.style.transform = "";
  }

  function setState(next, opts = {}) {
    if (next === "open") next = "panel";
    root.dataset.state = next;
    const open = next !== "closed";
    root.classList.toggle("is-open", open);
    root.classList.toggle("has-panel", next === "panel");
    if (next === "panel") preferPanel = true;
    syncLayout();
    if (launcher) {
      launcher.setAttribute("aria-expanded", open ? "true" : "false");
      launcher.tabIndex = open ? -1 : 0;
    }
    syncComposerSize();
    scheduleGlassRefresh();
    syncBeams();
    const focusEl = opts.focusComposer?.input;
    if (open && !opts.skipFocus && focusEl) {
      window.setTimeout(
        () => {
          // Taking focus back would shut a grid someone just opened.
          if (!modelBoardOpen()) focusEl.focus({ preventScroll: true });
        },
        reduceMotion ? 0 : 420
      );
    }
  }

  // Pill left/width spring is 0.7s with overshoot. Rebuilding glass mid-tween
  // leaves a pill-sized displacement rim inset inside the settled circle.
  const PILL_SPRING_MS = 780;
  let glassTimer = 0;
  let glassTransitionHandler = null;

  function pillEls() {
    return composers.map((c) => c.pill).filter(Boolean);
  }

  function scheduleGlassRefresh() {
    window.clearTimeout(glassTimer);
    const pills = pillEls();
    if (glassTransitionHandler) {
      pills.forEach((pill) => pill.removeEventListener("transitionend", glassTransitionHandler));
      glassTransitionHandler = null;
    }

    if (reduceMotion || !pills.length) {
      refreshGlass();
      return;
    }

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(glassTimer);
      if (glassTransitionHandler) {
        pills.forEach((pill) => pill.removeEventListener("transitionend", glassTransitionHandler));
        glassTransitionHandler = null;
      }
      refreshGlass();
    };

    glassTransitionHandler = (event) => {
      if (!pills.includes(event.target)) return;
      if (
        event.propertyName !== "width" &&
        event.propertyName !== "left" &&
        event.propertyName !== "height"
      ) {
        return;
      }
      finish();
    };
    pills.forEach((pill) => pill.addEventListener("transitionend", glassTransitionHandler));
    glassTimer = window.setTimeout(finish, PILL_SPRING_MS);
  }

  function queuedCount() {
    return messages.filter((m) => m && m.queued).length;
  }

  function queueFull() {
    return queuedCount() >= MAX_QUEUED;
  }

  function updateComposerEnabled() {
    const full = queueFull();
    for (const composer of composers) {
      if (composer.input) composer.input.disabled = false;
    }
    const submit = threadComposer.sendBtn;
    if (submit) {
      // Keep enabled while busy so hold-to-interrupt still works at queue cap.
      submit.disabled = full && !mainBusy;
      submit.title = full && !mainBusy
        ? `Queue full (max ${MAX_QUEUED}). Wait for a reply.`
        : mainBusy
          ? `Hold send or Enter ${HOLD_LABEL} to interrupt instead of queueing`
          : "";
    }
    if (historyComposer.sendBtn) {
      historyComposer.sendBtn.disabled = false;
      historyComposer.sendBtn.title = "";
    }
  }

  /** Follows the bottom while the reader is there; scrolling up turns it off. */
  let stickToBottom = true;
  /** Widgets resize by postMessage and pictures load late, after the render scrolled. */
  const pinObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          if (stickToBottom && messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
        })
      : null;
  if (messagesEl) {
    pinObserver?.observe(messagesEl);
    messagesEl.addEventListener(
      "scroll",
      () => {
        stickToBottom =
          messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
      },
      { passive: true }
    );
  }

  function clearMessagesDom() {
    if (!messagesEl) return;
    clearWorkBoxes();
    pinObserver?.disconnect();
    pinObserver?.observe(messagesEl);
    messagesEl.innerHTML = "";
    stickToBottom = true;
  }

  function messageReuseKey(msg) {
    const shown = presentMessage(msg);
    return JSON.stringify({
      role: msg.role,
      content: shown.text,
      files: shown.files.map((f) => f.name),
      widgets: msg.widgets || null,
      mailFrom: agentMailId(msg),
      resume: resumeId(msg),
      blocked: blockedId(msg),
    });
  }

  /** The id to resume a cut-off reply with, or "" when it is not this person's. */
  function resumeId(msg) {
    const mark = msg?.resume;
    return mark && (!myKey || mark.by === myKey) ? mark.id : "";
  }

  /** The id to answer a turn with that a safeguard stopped, or "" when there is nothing for this person to choose. */
  function blockedId(msg) {
    const mark = msg?.blocked;
    return mark?.choices?.length && !mark.answer && (!myKey || !mark.by || mark.by === myKey) ? mark.id : "";
  }

  function messagesFingerprint(list) {
    return JSON.stringify(
      (list || []).map((m) => {
        const shown = presentMessage(m);
        return {
          role: m.role,
          content: shown.text,
          files: shown.files.map((f) => f.name),
          queued: Boolean(m.queued),
          pending: Boolean(m.pending),
          queueId: m.queued && m.queueId ? String(m.queueId) : "",
          widgets: m.widgets || null,
          mailFrom: agentMailId(m),
          resume: resumeId(m),
          blocked: blockedId(m),
          results: m.subagentResults || null,
        };
      })
    );
  }

  function setBusyLabel(next) {
    const label = String(next || "").trim() || "Working…";
    if (busyLabel === label) return;
    busyLabel = label;
    workingEl?.setAttribute("aria-label", busyLabel);
  }

  function removeWorkingEl() {
    workingOrb?.destroy();
    workingOrb = null;
    workingEl?.remove();
    workingEl = null;
  }

  /** Nine boxes can turn at once. The small ones do it at half the rate. */
  const SUB_ORB = { size: 35, dot: 1.7, ink: 0.45, fps: 30 };

  /** chat-orb.js is a deferred module; mount once it has set window.YLOrb. */
  function mountOrbs() {
    if (!workingEl && !subBoxes.size) return;
    if (typeof window.YLOrb?.mount !== "function") {
      if (orbWaiting) return;
      orbWaiting = true;
      window.addEventListener(
        "ylorb-ready",
        () => {
          orbWaiting = false;
          mountOrbs();
        },
        { once: true }
      );
      return;
    }
    if (workingEl && !workingOrb) {
      workingOrb = window.YLOrb.mount(workingEl.querySelector("canvas"), { size: 70 });
    }
    for (const box of subBoxes.values()) {
      if (box.orb) continue;
      const canvas = box.el.querySelector("canvas");
      box.orb = window.YLOrb.mount(canvas, box.ended ? { ...SUB_ORB, still: true } : SUB_ORB);
    }
  }

  /** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} name */
  function buildWorkBox(tag, name) {
    const el = document.createElement(tag);
    el.className = `yan-chat-bubble yan-chat-bubble--assistant yan-chat-working ${name}`.trim();
    el.dataset.liquidGlass = "rounded";
    const canvas = document.createElement("canvas");
    canvas.className = "yan-chat-working-orb";
    canvas.setAttribute("aria-hidden", "true");
    el.appendChild(canvas);
    return el;
  }

  /** Take what is empty out of the message list. */
  function trimWorkEl() {
    if (!workEl) return;
    const row = workEl.querySelector(":scope > .yan-chat-subs");
    if (row && !row.childElementCount) row.remove();
    if (workEl.childElementCount) return;
    pinObserver?.unobserve(workEl);
    workEl.remove();
    workEl = null;
  }

  /** Another chat takes the screen, so nothing fades. */
  function clearWorkBoxes() {
    removeWorkingEl();
    for (const box of subBoxes.values()) box.orb?.destroy();
    subBoxes.clear();
    workEl?.remove();
    workEl = null;
  }

  /** The box the keyboard is on. Moving it in the page takes the focus away. */
  function focusedBox() {
    const el = document.activeElement;
    return [...subBoxes.values()].find((box) => box.el === el)?.el || null;
  }

  /** @param {HTMLElement|null} el */
  function refocusBox(el) {
    if (!el || document.activeElement === el) return;
    if (el.isConnected) el.focus({ preventScroll: true });
    // On a phone the message box would open the keyboard.
    else if (desktopEnterSends()) threadComposer.input?.focus({ preventScroll: true });
  }

  // subagent-boxes-start: server/web-chat-sync.test.js runs this block on its own.
  /**
   * Where the boxes of ended subagents go. Each subagent has one, at its latest
   * result. Results with no message between them share a row. The newest ones
   * share the row of the working boxes until a message comes after them.
   * @param {{ queued?: boolean, subagentResults?: SubagentResult[] }[]} list
   * @param {{ sessionId: string }[]} working these have a working box, so no gray one
   * @returns {{ rows: Map<number, SubagentResult[]>, tail: SubagentResult[] }}
   *   rows: by the index of the message each row stands at
   */
  function placeResults(list, working) {
    const live = new Set(working.map((sub) => sub.sessionId));
    /** @type {Map<string, { row: number, result: SubagentResult }>} */
    const latest = new Map();
    let row = -1;
    list.forEach((msg, i) => {
      // Queued messages wait under the working boxes.
      if (msg.queued) return;
      if (!msg.subagentResults) row = -1;
      else if (row < 0) row = i;
      for (const result of msg.subagentResults || []) {
        latest.delete(result.sessionId);
        latest.set(result.sessionId, { row, result });
      }
    });
    /** @type {Map<number, SubagentResult[]>} */
    const rows = new Map();
    for (const { row: at, result } of latest.values()) {
      if (live.has(result.sessionId)) continue;
      if (!rows.has(at)) rows.set(at, []);
      rows.get(at).push(result);
    }
    const tail = rows.get(row) || [];
    rows.delete(row);
    return { rows, tail };
  }
  // subagent-boxes-end

  const RESULT_WORDS = { completed: "finished", failed: "failed", cancelled: "stopped" };

  /** The order subagents were first seen at work here, so a box stays where it is when it ends. */
  /** @type {Map<string, number>} */
  const launchOrder = new Map();

  /** Ended ones that never worked while this page looked come first. */
  function inLaunchOrder(rows) {
    return [...rows].sort(
      (a, b) => (launchOrder.get(a.sessionId) ?? -1) - (launchOrder.get(b.sessionId) ?? -1)
    );
  }

  /**
   * Put one box per row into a container. The caller drops the boxes no row used.
   * @param {Element} container
   * @param {{ sessionId: string, title: string, lastUpdate?: string, status?: string }[]} rows status: how it ended. None while it works
   * @param {Set<string>} used
   * @returns {boolean} true when a box was added
   */
  function placeSubBoxes(container, rows, used) {
    let added = false;
    /** @type {Element|null} */
    let before = null;
    for (const sub of rows) {
      const sid = sub.sessionId;
      const ended = sub.status != null;
      used.add(sid);
      let box = subBoxes.get(sid);
      if (!box) {
        const el = buildWorkBox("button", "yan-chat-sub");
        el.type = "button";
        el.dataset.filterId = `lg-home-chat-sub-${++bubbleSeq}`;
        el.addEventListener("click", () => openSubagent(sid));
        box = { el, orb: null, ended };
        subBoxes.set(sid, box);
        added = true;
      }
      if (box.ended !== ended) {
        box.orb?.destroy();
        box.orb = null;
        box.ended = ended;
      }
      const { el } = box;
      el.classList.toggle("is-ended", ended);
      const state = ended ? RESULT_WORDS[sub.status] || RESULT_WORDS.completed : "working";
      el.setAttribute("aria-label", `${sub.title}, ${state}`);
      el.title = ended ? `${sub.title}, ${state}` : [sub.title, sub.lastUpdate].filter(Boolean).join("\n");
      const slot = before ? before.nextElementSibling : container.firstElementChild;
      if (slot !== el) container.insertBefore(el, slot);
      before = el;
    }
    return added;
  }

  function buildSubRow() {
    const row = document.createElement("div");
    row.className = "yan-chat-subs";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Subagents");
    // The list around it reads every change aloud.
    row.setAttribute("aria-live", "off");
    return row;
  }

  /** @returns {boolean} true when a box was added */
  function syncSubBoxes() {
    for (const sub of openSubagents) {
      if (!launchOrder.has(sub.sessionId)) launchOrder.set(sub.sessionId, launchOrder.size);
    }
    const { rows, tail } = placeResults(messages, openSubagents);
    const used = new Set();
    let added = false;
    for (const [at, results] of rows) {
      const turn = messagesEl.querySelector(`:scope > [data-results-at="${at}"]`);
      if (turn) added = placeSubBoxes(turn, inLaunchOrder(results), used) || added;
    }
    const last = inLaunchOrder([...tail, ...openSubagents]);
    if (last.length) {
      let row = workEl.querySelector(":scope > .yan-chat-subs");
      if (!row) {
        row = buildSubRow();
        workEl.prepend(row);
      }
      added = placeSubBoxes(row, last, used) || added;
    }
    for (const [sid, box] of subBoxes) {
      if (used.has(sid)) continue;
      subBoxes.delete(sid);
      box.orb?.destroy();
      box.el.remove();
    }
    return added;
  }

  function syncWorkingEl() {
    if (!messagesEl) return;
    const focused = focusedBox();
    // A follow-up still waiting on its POST stays faded. Leave the big orb off
    // until that send lands, then put it under the message. Queued turns are
    // already on the server, so the orb can sit above those.
    const showMain = mainBusy && !messages.some((m) => m && m.pending);
    const { tail } = placeResults(messages, openSubagents);
    if (!workEl && (showMain || openSubagents.length || tail.length)) {
      workEl = document.createElement("div");
      workEl.className = "yan-chat-work";
      pinObserver?.observe(workEl);
    }
    let created = syncSubBoxes();
    if (!showMain) removeWorkingEl();
    else if (!workingEl) {
      workingEl = buildWorkBox("div", "");
      workingEl.dataset.filterId = "lg-home-chat-working";
      workingEl.setAttribute("role", "status");
      workingEl.setAttribute("aria-label", busyLabel);
      workEl.appendChild(workingEl);
      created = true;
    }
    trimWorkEl();
    placeWorkEl();
    refocusBox(focused);
    mountOrbs();
    if (created) refreshGlass();
  }

  /** At the end of the chat, above the messages that wait for their turn. */
  function placeWorkEl() {
    if (!workEl) return;
    const firstQueued = messagesEl.querySelector(":scope > .yan-chat-turn--queued");
    const placed = firstQueued
      ? workEl.nextElementSibling === firstQueued
      : messagesEl.lastElementChild === workEl;
    if (!placed) messagesEl.insertBefore(workEl, firstQueued);
  }

  function syncQueuedTurn(turn, msg) {
    const queued = Boolean(msg && msg.queued);
    turn.classList.toggle("yan-chat-turn--pending", Boolean(msg && msg.pending) && !queued);
    turn.classList.toggle("yan-chat-turn--queued", queued);
    if (!queued) {
      turn.removeAttribute("title");
      delete turn.dataset.queueId;
      turn.classList.remove("is-interrupt-armed");
      return;
    }
    turn.title = `Hold ${HOLD_LABEL}, then release, to interrupt with this message`;
    if (msg.queueId) turn.dataset.queueId = String(msg.queueId);
    else delete turn.dataset.queueId;
  }

  /** The button under "The reply was cut off." */
  function buildResume(id) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "yan-chat-resume";
    button.dataset.liquidGlass = "rounded";
    button.dataset.lgRadius = "17";
    button.dataset.filterId = `lg-home-chat-resume-${++bubbleSeq}`;
    button.setAttribute("aria-label", "Resume the reply");
    button.innerHTML =
      '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg><span>Resume</span>';
    button.addEventListener("click", () => resumeReply(id));
    return button;
  }

  function syncResume(turn, msg) {
    const held = resuming.has(resumeId(msg) || blockedId(msg));
    for (const button of turn.querySelectorAll(".yan-chat-resume")) button.disabled = held;
  }

  /** What the person can do after a safeguard stopped their message. */
  function buildChoices(msg) {
    const row = document.createElement("div");
    row.className = "yan-chat-choices";
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Choose how to go on");
    for (const choice of msg.blocked.choices) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `yan-chat-resume yan-chat-choice${choice.id === "stop" ? " is-plain" : ""}`;
      button.dataset.liquidGlass = "rounded";
      button.dataset.lgRadius = "17";
      button.dataset.filterId = `lg-home-chat-choice-${++bubbleSeq}`;
      const label = document.createElement("span");
      label.textContent = choice.label;
      button.appendChild(label);
      button.addEventListener("click", () => resumeReply(msg.blocked.id, choice));
      row.appendChild(button);
    }
    return row;
  }

  /** A row of ended subagents that a message came after. syncSubBoxes fills it. */
  function buildResultsTurn(key) {
    const turn = buildSubRow();
    turn.classList.add("yan-chat-turn");
    turn.dataset.reuseKey = key;
    return turn;
  }

  function buildTurn(msg, msgIndex) {
    const mailed = Boolean(agentMailId(msg));
    const turn = document.createElement("div");
    turn.className = `yan-chat-turn yan-chat-turn--${msg.role}${mailed ? " yan-chat-turn--mail" : ""}`;
    if (mailed) {
      turn.setAttribute("role", "group");
      turn.setAttribute("aria-label", "From another agent");
    }
    turn.dataset.reuseKey = messageReuseKey(msg);
    syncQueuedTurn(turn, msg);
    if (msg.role === "user") appendSentFileTiles(turn, msg);
    const text = presentMessage(msg).text;
    if (text.trim()) {
      const el = document.createElement("div");
      el.className = `yan-chat-bubble yan-chat-bubble--${msg.role}${mailed ? " yan-chat-bubble--mail" : ""}`;
      el.dataset.liquidGlass = "rounded";
      el.dataset.filterId = `lg-home-chat-b-${++bubbleSeq}`;
      if (msg.role === "assistant" || mailed) {
        el.classList.add("md-body");
        const api = window.YLMarkdown;
        el.innerHTML =
          api && typeof api.render === "function" ? api.render(text) : text;
      } else {
        const inner = document.createElement("span");
        inner.className = "yan-chat-bubble-in";
        inner.textContent = text;
        el.appendChild(inner);
      }
      turn.appendChild(el);
    }
    if (msg.role === "assistant") {
      const row = renderWidgetsRow(msg, msgIndex);
      if (row) turn.appendChild(row);
      const cut = resumeId(msg);
      if (cut) turn.appendChild(buildResume(cut));
      if (blockedId(msg)) turn.appendChild(buildChoices(msg));
      syncResume(turn, msg);
    }
    return turn;
  }

  /**
   * @param {{ forceScroll?: boolean }} [opts]
   */
  function renderMessagesDom(opts = {}) {
    if (!messagesEl) return;
    const forceScroll = Boolean(opts.forceScroll);
    const nearBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    const prevScroll = messagesEl.scrollTop;
    const focused = focusedBox();
    /** @type {Map<string, number>} */
    const widgetScrolls = new Map();
    for (const row of messagesEl.querySelectorAll(".yan-chat-widgets")) {
      const turn = row.closest(".yan-chat-turn");
      const key = turn?.dataset.reuseKey || "";
      if (key) widgetScrolls.set(key, row.scrollLeft);
    }

    const existing = [...messagesEl.querySelectorAll(":scope > .yan-chat-turn")];
    /** @type {Map<string, HTMLElement>} */
    const pool = new Map();
    for (const el of existing) {
      const key = el.dataset.reuseKey || "";
      if (key && !pool.has(key)) pool.set(key, el);
      else {
        pinObserver?.unobserve(el);
        el.remove();
      }
    }

    /** @type {HTMLElement[]} */
    const nextTurns = [];
    let addedGlass = false;
    const { rows: resultRows } = placeResults(messages, openSubagents);
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.subagentResults) {
        if (!resultRows.has(i)) continue;
        const rowKey = `results-${i}`;
        const row = pool.get(rowKey) || buildResultsTurn(rowKey);
        pool.delete(rowKey);
        row.dataset.resultsAt = String(i);
        nextTurns.push(row);
        continue;
      }
      const key = messageReuseKey(msg);
      let turn = pool.get(key);
      if (turn) {
        pool.delete(key);
        syncQueuedTurn(turn, msg);
        syncResume(turn, msg);
      } else {
        turn = buildTurn(msg, i);
        pinObserver?.observe(turn);
        if (turn.querySelector("[data-liquid-glass]")) addedGlass = true;
      }
      nextTurns.push(turn);
    }
    for (const leftover of pool.values()) {
      pinObserver?.unobserve(leftover);
      leftover.remove();
    }

    let anchor = null;
    for (const turn of nextTurns) {
      const slot = anchor ? anchor.nextElementSibling : messagesEl.firstElementChild;
      // The working boxes stay where they are, so none of them starts over.
      const next = slot && slot === workEl ? slot.nextElementSibling : slot;
      if (next !== turn) messagesEl.insertBefore(turn, slot);
      anchor = turn;
    }

    syncWorkingEl();
    refocusBox(focused);

    for (const row of messagesEl.querySelectorAll(".yan-chat-widgets")) {
      const turn = row.closest(".yan-chat-turn");
      const left = widgetScrolls.get(turn?.dataset.reuseKey || "");
      if (Number.isFinite(left)) row.scrollLeft = left;
    }

    if (forceScroll || nearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      stickToBottom = true;
    } else {
      messagesEl.scrollTop = prevScroll;
    }
    updateComposerEnabled();
    applyQueueHoldChrome();
    if (addedGlass) refreshGlass();
  }

  /**
   * @param {string} role
   * @param {string} text
   * @param {{ queued?: boolean, pending?: boolean, notice?: boolean }} [opts]
   */
  function appendBubble(role, text, opts = {}) {
    /** @type {{ role: string, content: string, queued?: boolean, pending?: boolean, files?: { name: string, mimeType: string }[] }} */
    const msg = { role, content: text };
    const files = normalizeMessageFiles(opts.files);
    if (files.length) msg.files = files;
    if (opts.notice) msg.notice = true;
    if (opts.queued) msg.queued = true;
    else if (opts.pending) msg.pending = true;
    if (opts.unsent) {
      msg.unsent = true;
      msg.serverBase = opts.serverBase ?? null;
      msg.sentAt = opts.sentAt;
      if (opts.ahead) msg.ahead = true;
    }
    const locals = (opts.localFiles || []).filter((f) => f instanceof File);
    if (locals.length) pendingLocalFiles.set(msg, locals);
    messages.push(msg);
    renderMessagesDom({ forceScroll: true });
    persistLocal();
    return msg;
  }

  function lastUserBubble() {
    if (!messagesEl) return null;
    const turns = messagesEl.querySelectorAll(
      ":scope > .yan-chat-turn--user:not(.yan-chat-turn--mail)"
    );
    const turn = turns[turns.length - 1];
    if (turn) return turn.querySelector(".yan-chat-bubble--user:not(.yan-chat-bubble--mail)");
    const bubbles = messagesEl.querySelectorAll(
      ":scope > .yan-chat-bubble--user:not(.yan-chat-bubble--mail)"
    );
    return bubbles[bubbles.length - 1] || null;
  }

  function flyUserBubble(originRect) {
    if (typeof window.yanChatSendFlight !== "function") return;
    const token = ++flightToken;
    flightBusy = true;
    window.yanChatSendFlight({
      destEl: lastUserBubble(),
      originRect,
      root,
      reduceMotion,
      onDone: () => {
        if (token !== flightToken) return;
        flightBusy = false;
        if (glassPending) {
          glassPending = false;
          refreshGlass();
        }
      },
    });
  }

  /** The view changes, so nothing of the last chat's work may linger. */
  function clearWork() {
    sending = false;
    mainBusy = false;
    openSubagents = NO_SUBS;
    root.classList.remove("is-busy");
  }

  /**
   * @param {boolean} busy anything in the open chat is at work
   * @param {boolean} [main] its main agent is
   * @param {SubagentRow[]} [subs] its subagents that are
   */
  function setBusy(busy, main = busy, subs = NO_SUBS) {
    const wasSending = sending;
    const wasMain = mainBusy;
    const hadSubs = openSubagents;
    sending = Boolean(busy);
    mainBusy = sending && Boolean(main);
    openSubagents = sending ? subs : NO_SUBS;
    if (!mainBusy) setBusyLabel("Working…");
    if (sending) startPolling();
    else stopPolling();
    if (sending === wasSending && mainBusy === wasMain && openSubagents === hadSubs) return;
    root.classList.toggle("is-busy", sending);
    const nearBottom =
      !messagesEl ||
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    // A subagent that starts or ends can move a box between the rows of the chat.
    if (openSubagents !== hadSubs) renderMessagesDom();
    else syncWorkingEl();
    if (sending && nearBottom && messagesEl) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    if (mainBusy !== wasMain) updateComposerEnabled();
    if (wasMain && !mainBusy && sessionId && !threadCol.hidden && !parentOf(sessionId)) {
      markChatRead(sessionId);
    }
    if (sending === wasSending) return;
    if (!sending && sessionId) {
      const chat = lastChats.find((c) => c && c.sessionId === sessionId);
      if (chat) chat.working = false;
    }
    renderHistoryList();
    syncBeams();
    if (wasSending && !sending && !syncLive()) refreshChats().catch(() => {});
  }

  function stopPolling() {
    if (pollTimer != null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    if (pollTimer != null) return;
    pollTimer = setInterval(() => {
      // resyncChat asks again when the tab comes back.
      if (document.visibilityState === "hidden") return;
      const gap = syncLive() ? RUN_POLL_MS : streamHealthy() ? SAFE_POLL_MS : 0;
      if (Date.now() - lastStateAt < gap) return;
      pollState().catch(() => {});
    }, POLL_MS);
  }

  /** @param {{ role?: string, content?: string, queued?: boolean }[]} list */
  function localMessages(list) {
    return list
      .filter((m) => m && (m.role === "user" || m.role === "assistant"))
      .map((m) => {
        /** @type {{ role: string, content: string, queued?: boolean, queueId?: string, widgets?: object[], files?: { name: string, mimeType: string }[] }} */
        const out = {
          role: String(m.role),
          content: String(m.content || ""),
        };
        if (m.at) out.at = String(m.at);
        if (m.queued) out.queued = true;
        if (m.queued && m.queueId) out.queueId = String(m.queueId);
        if (Array.isArray(m.widgets) && m.widgets.length) out.widgets = m.widgets;
        const files = normalizeMessageFiles(m.files);
        if (files.length) out.files = files;
        const mailFrom = agentMailId(m);
        if (mailFrom) out.mailFrom = mailFrom;
        if (m.resume?.id) out.resume = { id: String(m.resume.id), by: String(m.resume.by || "") };
        if (m.blocked?.id) out.blocked = m.blocked;
        const results = (Array.isArray(m.subagentResults) ? m.subagentResults : []).filter(
          (r) => r?.sessionId
        );
        if (results.length) {
          out.subagentResults = results.map((r) => ({
            sessionId: String(r.sessionId),
            title: String(r.title || "Subagent"),
            status: String(r.status || ""),
          }));
        }
        return out;
      });
  }

  // landed-start: server/web-chat-sync.test.js runs this block on its own.
  /** A server clock and this one may differ by this much. */
  const CLOCK_SLACK_MS = 5000;

  /**
   * Where the server's list already holds a message sent from here. When this
   * page had no copy of the chat at the time, only a row as new as the send
   * counts. The same words from last week are another message.
   * @param {object[]} list
   * @param {{ content?: string, serverBase?: number|null, sentAt?: number, ahead?: boolean }} msg
   *   ahead: it goes in front of the queue, so a queued row is not it
   * @param {Set<number>} [claimed]
   */
  function landedAt(list, msg, claimed) {
    const base = Number(msg.serverBase) || 0;
    const since = msg.serverBase == null ? (Number(msg.sentAt) || 0) - CLOCK_SLACK_MS : 0;
    const text = String(msg.content || "").trim();
    return list.findIndex(
      (m, i) =>
        i >= base &&
        !claimed?.has(i) &&
        m.role === "user" &&
        !agentMailId(m) &&
        !(msg.ahead && m.queued) &&
        (!since || m.queued || Date.parse(m.at) >= since) &&
        String(m.content || "").trim() === text
    );
  }
  // landed-end

  /**
   * @param {{ role?: string, content?: string, queued?: boolean }[]} list
   */
  function applyServerMessages(list) {
    if (!Array.isArray(list)) return;
    const next = localMessages(list);
    // Sends the server has not accepted yet stay at the end. A live event can
    // beat the POST's 202, so the server list may already hold one: drop the
    // local copy then, or the bubble shows twice.
    /** @type {Set<number>} */
    const claimed = new Set();
    for (const p of messages) {
      if (!p || !p.unsent) continue;
      const at = landedAt(next, p, claimed);
      if (at >= 0) claimed.add(at);
      else next.push(p);
    }
    // Why a send was refused. The server does not keep it, and a poll in a busy
    // chat would take it away two seconds later.
    for (const m of messages) if (m && m.notice) next.push(m);
    if (messagesFingerprint(next) === messagesFingerprint(messages)) {
      maybeFlushPendingQueueInterrupt();
      return;
    }
    messages = next;
    renderMessagesDom();
    persistLocal();
    maybeFlushPendingQueueInterrupt();
  }

  /** One GET /agent/state at a time. Calls during it share it and ask for one more after. */
  function pollState() {
    if (pollInflight) {
      pollAgain = true;
      return pollInflight;
    }
    pollInflight = pollStateOnce().finally(() => {
      pollInflight = null;
      if (pollAgain) {
        pollAgain = false;
        pollState().catch(() => {});
      }
    });
    return pollInflight;
  }

  async function pollStateOnce() {
    if (!sessionId || !window.YanMacApi) return;
    const requested = sessionId;
    const gen = viewGen;
    const epoch = stateEpoch;
    const rev = revOf(requested);
    const res = await window.YanMacApi.macFetch(
      `${API}/agent/state?sessionId=${encodeURIComponent(requested)}&rev=${encodeURIComponent(rev)}`,
      { method: "GET", timeoutMs: 15_000 }
    );
    if (sessionId !== requested || gen !== viewGen) return;
    const data = await res.json().catch(() => ({}));
    if (sessionId !== requested || gen !== viewGen) return;
    if (data.sessionId && data.sessionId !== sessionId) return;
    if (epoch !== stateEpoch && res.ok && !data.rev) {
      // A send or resume applied newer state while this was in flight. With a
      // rev, the copy itself knows which one is newer.
      pollAgain = true;
      return;
    }
    if (res.status === 404 || res.status === 403) {
      const up = parentOf(requested);
      // Cleared on another device (or TTL) — wipe local transcript too.
      dropCopy(requested);
      if (up) {
        openHistoryChat(up);
        return;
      }
      rescuePick(requested);
      sessionId = null;
      messages = [];
      preferPanel = false;
      showThread = false;
      setBusy(false);
      clearMessagesDom();
      clearLocal();
      if (state() !== "closed") showHistory();
      else {
        showingHistory = false;
        syncLayout();
      }
      return;
    }
    if (!res.ok) return;
    lastStateAt = Date.now();
    if (data.navigate) {
      try {
        window.__homeNavigate?.(data.navigate);
      } catch {
        /* ignore */
      }
    }
    if (!data.unchanged && !Array.isArray(data.messages)) return;
    if (!takeChatReply(requested, data, rev)) {
      pollAgain = true;
      return;
    }
    showCopy();
    readMissed(requested);
  }

  /**
   * @param {{ fresh?: boolean, gen?: number, choice?: ModelChoice|null }} [opts]
   * fresh: always start a new session. A sessionId set by anything else since
   * the send began belongs to another chat.
   */
  async function ensureSession(opts = {}) {
    if (!opts.fresh && sessionId) return sessionId;
    if (starting) {
      while (starting) await new Promise((r) => setTimeout(r, 80));
      if (!opts.fresh) return sessionId;
    }
    starting = true;
    try {
      const res = await window.YanMacApi.macFetch(`${API}/agent/start`, {
        method: "POST",
        json: { ...(opts.choice ? { modelChoice: opts.choice } : {}), rev: "" },
        timeoutMs: 120_000,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.sessionId) {
        const err = new Error(data.error || `start failed (${res.status})`);
        // A refusal has words for the person. A crash does not.
        if (data.code && data.error) /** @type {any} */ (err).refusal = data;
        throw err;
      }
      if (data.rev) takeChatReply(String(data.sessionId), { messages: [], ...data }, "");
      // The user may have opened another chat while this one started.
      if (opts.gen == null || opts.gen === viewGen) {
        sessionId = data.sessionId;
        persistLocal();
        adoptStartingChoice(data.sessionId, opts.choice || null);
      } else {
        noteChoiceSent(data.sessionId, opts.choice || null);
      }
      spendNewChatPick(opts.choice);
      syncModelPickers();
      return String(data.sessionId);
    } finally {
      starting = false;
    }
  }

  /**
   * The chat shows the lost send after all. Take back its error and the text
   * that went back in the box, so the same words sent next are a new message.
   */
  function settleLostSend(rows) {
    const lost = lostSend;
    if (!lost || lost.sid !== sessionId || landedAt(rows, lost.msg) < 0) return;
    lostSend = null;
    messages = messages.filter((m) => m && !m.notice);
    for (const composer of composers) {
      if (String(composer.input?.value || "").trim() !== lost.text) continue;
      if (composer.pendingFiles.map((f) => f.name).join("\n") !== lost.files) continue;
      const id = composer.draftId;
      unbindComposerDraft(composer);
      clearComposerUi(composer);
      if (id) saveDraft(id, { text: "" });
    }
    renderMessagesDom();
  }

  /**
   * A send failed after its chat was left, where nobody would see its error.
   * Its text becomes a draft in the list, tried until the Mac takes it.
   * @param {string} id
   * @param {string} text
   * @param {string} sid the chat it was for, or "" for a new one
   * @param {string} was when that draft was last saved, at the time of the send
   */
  async function keepUnsent(id, text, sid, was) {
    // The account change already put it away.
    if (accountLeft) return;
    const item = { id, text, sid, was };
    keeping.add(item);
    try {
      await saveUnsent(id, text, sid, was);
    } finally {
      keeping.delete(item);
    }
  }

  async function saveUnsent(id, text, sid, was) {
    for (let tries = 0; tries < 40 && !draftsApiMissing; tries += 1) {
      // Something newer is being written there. This one gets its own row.
      const now = listCopy.drafts.find((d) => d?.id === id);
      if (now && now.text === text) return;
      if (!id || composers.some((c) => c.draftId === id) || (now && now.updated !== was)) {
        id = newDraftId();
        sid = "";
      }
      await saveDraft(id, { text, ...(sid ? { sessionId: sid } : {}) });
      if (listCopy.drafts.some((d) => d?.id === id)) return;
      await new Promise((r) => window.setTimeout(r, 15_000));
    }
  }

  /** Texts keepUnsent has not saved yet. */
  /** @type {Set<{ id: string, text: string, sid: string, was: string }>} */
  const keeping = new Set();
  /** Sends whose answer has not come yet, so leaving and reopening the chat keeps their bubble. */
  /** @type {Set<{ sid: string, msg: object, draft: { id: string, text: string, sid: string, was: string } }>} */
  const liveSends = new Set();

  /*
   * Another account signed in, and this page is about to reload as them
   * (js/mac-api.js). What was typed here and is not on the Mac yet waits in
   * this browser under the account that typed it. Only that account's own page
   * reads it, and turns it into drafts.
   */
  let accountLeft = false;
  const unsentKey = (email) => `yl-chat-unsent-v1:${API}|${email}`;

  function readUnsent(email) {
    try {
      const items = JSON.parse(localStorage.getItem(unsentKey(email)) || "[]");
      return Array.isArray(items) ? items.filter((x) => x && typeof x.text === "string") : [];
    } catch {
      return [];
    }
  }

  function putAwayUnsent(email, items) {
    if (!email || !items.length) return;
    try {
      const all = [...readUnsent(email), ...items];
      localStorage.setItem(unsentKey(email), JSON.stringify(all));
    } catch {
      /* private mode, or full */
    }
  }

  window.YanMacApi?.onAccountLeave?.((email) => {
    /** One entry per draft. A send is newer than the save that was on its way. */
    const byDraft = new Map();
    const add = (item) => {
      if (String(item.text || "").trim()) byDraft.set(item.id || newDraftId(), item);
    };
    const stamp = (id) => String(listCopy.drafts.find((d) => d?.id === id)?.updated || "");
    for (const [id, body] of savingDrafts) {
      add({ id, text: body.text, sid: body.sessionId || "", was: stamp(id) });
    }
    for (const item of [...keeping, ...restoring]) add(item);
    for (const send of liveSends) add({ ...send.draft, chat: send.sid, sentAt: send.msg.sentAt });
    for (const composer of composers) {
      const id = composer.draftId || "";
      const saved = id && !composer.dirty && !savingDrafts.has(id) && !draftsApiMissing;
      const text = String(composer.input?.value || "");
      if (id && !saved) byDraft.delete(id);
      if (!saved) add({ id, text, sid: composer.draftSessionId || "", was: stamp(id) });
      unbindComposerDraft(composer);
      clearComposerUi(composer);
    }
    putAwayUnsent(email, [...byDraft.values()]);
    accountLeft = true;
  });

  /** Whether a send that was on its way when the page left did arrive. */
  async function arrived({ chat, text, sentAt }) {
    if (!chat) return false;
    try {
      const res = await window.YanMacApi.macFetch(
        `${API}/agent/state?sessionId=${encodeURIComponent(chat)}&rev=`,
        { method: "GET", timeoutMs: 15_000 }
      );
      const rows = localMessages((await res.json()).messages || []);
      return landedAt(rows, { content: text, serverBase: null, sentAt }) >= 0;
    } catch {
      return false;
    }
  }

  /** Before any draft goes in a box, so the boxes get the restored text. */
  async function restoreUnsent(email) {
    const items = email ? readUnsent(email) : [];
    if (!items.length) return;
    // Taken first, so a second tab does not save them too.
    try {
      localStorage.removeItem(unsentKey(email));
    } catch {
      return;
    }
    restoringFor = email;
    for (const x of items) restoring.add(x);
    // What the Mac has now, so newer text there is not replaced.
    const saved = refreshChats()
      .catch(() => {})
      .then(() =>
        Promise.all(
          items.map(async (x) => {
            if (!(await arrived(x))) await keepUnsent(x.id, x.text, x.sid, x.was);
            if (!accountLeft) restoring.delete(x);
          })
        )
      );
    await Promise.race([saved, new Promise((r) => window.setTimeout(r, 6000))]);
  }

  let restoringFor = "";
  /** Taken out of the browser and not on the Mac yet. */
  const restoring = new Set();
  window.addEventListener("pagehide", () => {
    if (!accountLeft) putAwayUnsent(restoringFor, [...restoring]);
  });
  /**
   * The last send that got no answer. The Mac may have run it, so the same
   * text sent again to the same chat is that send, not a new one.
   * @type {{ sid: string, fresh: boolean, text: string, files: string, clientId: string, msg: object, rev: string, at: number }|null}
   */
  let lostSend = null;
  const LOST_SEND_MS = 10 * 60_000;
  /** Waits before asking again after a send without an answer. A worker restart takes a few seconds. */
  const RESEND_MS = [1200, 2500, 5000];

  /**
   * POST a message. When no answer comes back, read the chat first, and post
   * again only when that cannot run it twice.
   * @param {string} sid
   * @param {Record<string, unknown>} body
   * @param {{ content: string, serverBase: number|null, sentAt: number }} msg
   * @param {{ firstRev: string, retry: boolean }} opts retry: an earlier tap of this send got no answer
   * @returns {Promise<{ ok: boolean, status: number, data: any, sentRev: string }>}
   */
  async function deliver(sid, body, msg, opts) {
    let readFirst = opts.retry;
    for (let attempt = 0; ; attempt += 1) {
      /** @type {any} */
      let failure = null;
      let answer = null;
      let mayPost = true;
      if (readFirst) {
        mayPost = false;
        const rev = revOf(sid);
        try {
          const res = await window.YanMacApi.macFetch(
            `${API}/agent/state?sessionId=${encodeURIComponent(sid)}&rev=${encodeURIComponent(rev)}`,
            { method: "GET", timeoutMs: 15_000 }
          );
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            const known = takeChatReply(sid, data, rev);
            const copy = chatCopies.get(sid);
            // The same epoch is the same worker, and it remembers the clientId.
            const same = Boolean(data.rev) && syncCore.sameEpoch(data.rev, opts.firstRev);
            if (known && !same && landedAt(copy.rows, msg) >= 0) {
              return { ok: true, status: 202, data: { ok: true }, sentRev: rev };
            }
            mayPost = known && Boolean(data.rev);
            // An older worker would run it twice.
            if (known && !data.rev) return { ok: false, status: 0, data: {}, sentRev: rev };
          } else if (res.status < 500) {
            return { ok: false, status: res.status, data, sentRev: rev };
          }
        } catch (err) {
          failure = err;
        }
      }
      if (mayPost) {
        const rev = revOf(sid);
        try {
          const res = await window.YanMacApi.macFetch(`${API}/agent/message`, {
            method: "POST",
            json: { ...body, rev },
            // Staging attachments can take a bit; 64MB JSON+base64 is slow on cellular.
            timeoutMs: 300_000,
          });
          const data = await res.json().catch(() => null);
          answer = { ok: res.ok && Boolean(data), status: res.status, data: data || {}, sentRev: rev };
          // Only a gateway, or the API without its worker, leaves it open whether it ran.
          if (answer.ok || (res.status < 502 && data)) return answer;
        } catch (err) {
          failure = err;
          // No token: nothing was posted.
          if (/** @type {any} */ (err)?.status) throw err;
        }
      }
      readFirst = true;
      if (attempt >= RESEND_MS.length) {
        // The live stream can show it arrived even when no answer gets through.
        const copy = chatCopies.get(sid);
        if (copy?.rev && landedAt(copy.rows, msg) >= 0) {
          return { ok: true, status: 202, data: { ok: true }, sentRev: copy.rev };
        }
        if (answer) return { ...answer, lost: true };
        throw Object.assign(failure || new Error("no answer"), { lost: true });
      }
      await new Promise((r) => window.setTimeout(r, RESEND_MS[attempt]));
    }
  }

  /**
   * @param {string} [raw]
   * @param {{ interrupt?: boolean }} [opts]
   */
  async function sendMessage(raw, opts = {}) {
    const composer = opts.composer || threadComposer;
    const fresh = composer.role === "history";
    const interrupt = Boolean(opts.interrupt) && !fresh && mainBusy;
    const text = String(raw || "").trim();
    const items = composer.pendingFiles.slice();
    if (!text && !items.length) return;
    if (!fresh && !interrupt && queueFull()) return;

    const draftId = composer.draftId;
    const draftSessionId = composer.draftSessionId;
    const saveInFlight = draftId ? draftSaves.get(draftId) : null;
    const draftWas = listCopy.drafts.find((d) => d?.id === draftId)?.updated || "";
    // Read before the view changes. A pick after this is for the next message.
    const choice = choiceToSend(composer.role);
    // The page the message is about. The POST can wait on an upload or a new
    // chat, and the person may open another page meanwhile.
    let ui = null;
    try {
      ui = window.__homeUiContext?.();
    } catch {
      /* ignore */
    }
    closeModelBoards();
    bootResumeDone = true;
    const fileNames = items.map((f) => f.name).join("\n");
    const again =
      lostSend &&
      lostSend.text === text &&
      lostSend.files === fileNames &&
      (fresh ? lostSend.fresh : lostSend.sid === sessionId) &&
      Date.now() - lostSend.at < LOST_SEND_MS
        ? lostSend
        : null;
    lostSend = null;
    // Clear the local copy now. The server copy lives until this POST is
    // accepted, and list refreshes in between must not refill the box.
    if (fresh) {
      viewGen += 1;
      stopPolling();
      sessionId = null;
      messages = [];
      clearWork();
      clearMessagesDom();
      if (again) sessionId = again.sid;
    }
    const newChat = !sessionId;
    if (newChat) startingChoice = choice;
    let freshHeld = newChat;
    if (freshHeld) freshSendsInFlight += 1;
    const releaseFresh = () => {
      if (!freshHeld) return;
      freshHeld = false;
      freshSendsInFlight = Math.max(0, freshSendsInFlight - 1);
    };
    showThread = true;
    if (fresh) {
      resetComposer(threadComposer);
      if (!wideEnough()) showingHistory = false;
    }

    const originRect = composer.pill ? composer.pill.getBoundingClientRect() : null;
    if (state() !== "panel") root.classList.add("is-send-flight");

    messages = messages.filter((m) => m && !m.notice);
    const willQueue = !fresh && mainBusy && !interrupt;
    // Idle chat: show the turn faded until the server accepts it. No orb or
    // beam yet. A busy chat keeps the queued / interrupt path.
    const usePending = !mainBusy;
    const held = localMessages(chatCopies.get(sessionId)?.rows || []);
    /** Where to look for it in the server's list. null: that list is not here yet. */
    const place = again
      ? { serverBase: again.msg.serverBase, sentAt: again.msg.sentAt, ahead: again.msg.ahead }
      : {
          serverBase:
            sessionId && !chatCopies.has(sessionId)
              ? null
              : held.filter((m) => !interrupt || !m.queued).length,
          sentAt: Date.now(),
          ahead: interrupt,
        };
    const localMsg = appendBubble("user", text, {
      queued: willQueue,
      pending: usePending,
      unsent: true,
      ...place,
      files: items.map((f) => ({ name: f.name, mimeType: f.mimeType || "" })),
      localFiles: items.map((f) => f.file).filter((f) => f instanceof File),
    });
    resetComposer(composer, { flush: false });
    setState("panel", { skipFocus: true });
    flyUserBubble(originRect);
    if (!usePending) {
      updateComposerEnabled();
      startPolling();
    }
    preferPanel = true;
    const sendGen = viewGen;

    let rowId = "";
    if (usePending) {
      rowId = localFileId();
      const draftRow = Boolean(draftId) && !draftSessionId;
      const followUp = !fresh && sessionId ? sessionId : "";
      // The server hides this chat, such as a scheduled agent that has not run.
      const unlisted =
        followUp &&
        (parentOf(followUp) || (historyLoaded && !lastChats.some((c) => c?.sessionId === followUp)));
      if (!unlisted) pendingRows.set(rowId, {
        key: followUp ? `s:${followUp}` : draftRow ? `d:${draftId}` : `p:${rowId}`,
        title: (text.split("\n")[0] || items[0]?.name || "Chat").slice(0, 80),
        updated: new Date().toISOString(),
        sessionId: followUp,
        draftId: draftRow ? String(draftId) : "",
        pending: true,
      });
      renderHistoryList();
    }
    const dropPendingRow = () => {
      if (rowId && pendingRows.delete(rowId)) renderHistoryList();
    };

    const removeLocalMsg = () => {
      const idx = messages.lastIndexOf(localMsg);
      if (idx >= 0) messages.splice(idx, 1);
    };

    const restoreComposer = () => {
      const target = !composer.column.hidden ? composer : threadComposer;
      if (target.draftId || String(target.input?.value || "") || target.pendingFiles.length) {
        return;
      }
      target.draftId = draftId;
      target.draftSessionId = draftSessionId;
      target.draftUpdated = "";
      if (target.input) target.input.value = text;
      target.pendingFiles = items.filter((f) => !f.removed);
      renderChips(target);
      syncComposerSize(target);
      if (draftId && text) onComposerEdit(target);
    };

    const reclaimSentComposer = () => {
      if (!draftId || !text) return;
      for (const c of composers) {
        if (c.userEdited) continue;
        if (String(c.input?.value || "").trim() !== text) continue;
        if (c.draftId && c.draftId !== draftId) continue;
        unbindComposerDraft(c);
        clearComposerUi(c);
      }
    };

    let accepted = false;
    const clientId = again ? again.clientId : newDraftId();
    const live = {
      sid: sessionId || "",
      msg: localMsg,
      draft: { id: draftId || "", text, sid: draftSessionId || "", was: draftWas },
    };
    liveSends.add(live);
    const noteLost = () => {
      if (!live.sid) return;
      const rev = firstRev;
      const msg = { content: text, ...place };
      lostSend = { sid: live.sid, fresh, text, files: fileNames, clientId, msg, rev, at: Date.now() };
    };
    let firstRev = again ? again.rev : "";
    try {
      if (draftId) {
        // The box is already clear. The server copy lives until this POST is
        // accepted, and list refreshes in between must not refill it.
        blockDraft(draftId);
        removeLocalDraft(draftId, { unsent: true });
        renderHistoryList();
      }
      const waitUploads = Promise.all([
        saveInFlight ? saveInFlight.catch(() => {}) : null,
        ...items.map((f) => (f.upload ? f.upload.catch(() => {}) : null)),
      ]);
      const [sid] = await Promise.all([
        ensureSession({ fresh: newChat, gen: sendGen, choice }),
        waitUploads,
      ]);
      releaseFresh();
      live.sid = sid;
      // Closed while it started: this send is still what the closed panel holds.
      if (!sessionId && messages.includes(localMsg)) {
        sessionId = sid;
        persistLocal();
      }
      if (!firstRev) firstRev = revOf(sid);
      // GET /agent/chats can list the new chat before the 202. Key the pending
      // row by session now so the list never shows it twice.
      const startedRow = rowId ? pendingRows.get(rowId) : null;
      if (startedRow && sid && !startedRow.sessionId) {
        const fromKey = startedRow.key;
        startedRow.sessionId = sid;
        startedRow.key = `s:${sid}`;
        startedRow.draftId = "";
        renameHistoryRow(fromKey, startedRow.key);
        renderHistoryList();
      }
      const fallback = items.filter((f) => !f.removed && !f.serverId && f.file);
      /** @type {{ name: string, mimeType: string, data: string }[]} */
      const attachments = await Promise.all(fallback.map((f) => fileToAttachment(f.file)));
      /** @type {Record<string, unknown>} */
      const body = { sessionId: sid, message: text, clientId };
      if (choice) body.modelChoice = choice;
      // Always name the draft. It was dropped from the local list at send
      // time, so "is it on the server" would miss one whose save just landed.
      if (draftId) body.draftId = draftId;
      if (attachments.length) body.attachments = attachments;
      if (interrupt) body.interrupt = true;
      if (ui && typeof ui === "object") body.uiContext = ui;

      const res = await deliver(sid, body, localMsg, { firstRev, retry: Boolean(again) });
      const data = res.data;
      const stale = sessionId !== sid;
      // Closed meanwhile, with the same chat still behind the circle.
      const away = !stale && sendGen !== viewGen;
      if (!res.ok) {
        dropPendingRow();
        if (res.lost || res.status === 0) noteLost();
        noteModelRefusal(data, sid, choice);
        if (stale) {
          if (text) keepUnsent(draftId || "", text, draftSessionId || "", draftWas);
          refreshChats().catch(() => {});
          return;
        }
        // Drop the optimistic bubble on failure.
        removeLocalMsg();
        renderMessagesDom();
        restoreComposer();
        if ((newChat || again?.fresh) && res.status === 404) {
          // The worker restarted before it saved the new chat. The next send starts one.
          dropCopy(sid);
          rescuePick(sid);
          sessionId = null;
        }
        let words = data.error || "Something went wrong.";
        if (!data.error && res.status === 503) {
          words =
            "The personal agent is unavailable. Try again in a minute.";
        } else if (!data.error && res.status === 429) {
          words = `Queue full (max ${MAX_QUEUED}). Wait for a reply before sending more.`;
        } else if (res.status === 0) {
          words = "Could not reach the personal agent. Is the Mac API running?";
        }
        appendBubble("assistant", words, { notice: true });
        if (!away) setState("panel");
        return;
      }
      accepted = true;
      noteChoiceSent(sid, choice);
      if (draftId) finishDraftBlock(draftId);
      // A refresh during the POST can put the saved draft back in the box.
      reclaimSentComposer();
      const row = rowId ? pendingRows.get(rowId) : null;
      if (row) {
        const fromKey = row.key;
        row.pending = false;
        row.sessionId = sid;
        row.key = `s:${sid}`;
        row.draftId = "";
        renameHistoryRow(fromKey, row.key);
      }
      // The 202 means the prompt reached the model, and this reply holds it.
      delete localMsg.pending;
      delete localMsg.unsent;
      liveSends.delete(live);
      const synced = Boolean(data.rev) || !Array.isArray(data.messages);
      if (Array.isArray(data.messages) && !takeChatReply(sid, data, res.sentRev)) {
        pollState().catch(() => {});
      }
      if (stale) {
        renderHistoryList();
        if (!syncLive()) refreshChats().catch(() => {});
        return;
      }
      stateEpoch += 1;
      lastStateAt = Date.now();
      const copy = chatCopies.get(sid);
      if (copy) applyServerMessages(copy.rows);
      // Clearing the flag can leave the fingerprint unchanged, so always
      // re-render to drop the fade.
      renderMessagesDom();
      persistLocal();
      if (synced && copy) showCopy();
      else setBusy(true);
      if (!away && state() !== "panel") setState("panel", { skipFocus: true });
      if (syncLive()) return;
      refreshChats().catch(() => {});
      // Keep busy + poll until assistant reply lands (and queue drains).
      if (sending) startPolling();
      if (!synced) await pollState();
    } catch (err) {
      if (accepted) {
        console.error("[home-chat] after send", err);
        return;
      }
      if (/** @type {any} */ (err)?.lost) noteLost();
      dropPendingRow();
      const refusal = /** @type {any} */ (err)?.refusal;
      if (refusal) noteModelRefusal(refusal, null, choice);
      if (live.sid ? sessionId !== live.sid : sendGen !== viewGen) {
        if (text) keepUnsent(draftId || "", text, draftSessionId || "", draftWas);
        refreshChats().catch(() => {});
        return;
      }
      if (!refusal) console.error("[home-chat]", err);
      removeLocalMsg();
      renderMessagesDom();
      restoreComposer();
      appendBubble(
        "assistant",
        refusal?.error || "Could not reach the personal agent. Is the Mac API running?",
        { notice: true }
      );
      if (sendGen === viewGen) setState("panel", { skipFocus: true });
    } finally {
      liveSends.delete(live);
      releaseFresh();
      if (draftId && !accepted) releaseDraftBlock(draftId);
      else if (accepted) reclaimSentComposer();
      const focus = !threadCol.hidden ? threadComposer : historyComposer;
      if (focus.input && state() !== "closed" && !modelBoardOpen()) {
        focus.input.focus({ preventScroll: true });
      }
    }
  }

  /**
   * Go on with a reply that was cut off. The server has the message, its files
   * and what was done so far. What the chat shows of the reply stays.
   * Asking twice is safe: the error is gone once the first one is accepted.
   * @param {string} id from the error row
   * @param {{ id: string, modelChoice?: ModelChoice }} [answer] the choice after a safeguard, when that is what the row is about
   */
  async function resumeReply(id, answer) {
    const sid = sessionId;
    if (!sid || !window.YanMacApi || resuming.has(id)) return;
    const choice = answer ? cleanChoice(answer.modelChoice) : choiceToSend("thread");
    closeModelBoards();
    resuming.add(id);
    messages = messages.filter((m) => m && !m.notice);
    renderMessagesDom();
    /** @type {Record<string, unknown>} */
    const body = answer
      ? { sessionId: sid, block: id, answer: answer.id, clientId: `${answer.id}-${id}` }
      : { sessionId: sid, resume: id, clientId: `resume-${id}` };
    if (choice && !answer) body.modelChoice = choice;
    try {
      const ui = window.__homeUiContext?.();
      if (ui && typeof ui === "object") body.uiContext = ui;
    } catch {
      /* ignore */
    }
    let words = "";
    try {
      for (let attempt = 0; ; attempt += 1) {
        const rev = revOf(sid);
        let res = null;
        let data = null;
        try {
          res = await window.YanMacApi.macFetch(`${API}/agent/message`, {
            method: "POST",
            json: { ...body, rev },
            timeoutMs: 60_000,
          });
          data = await res.json().catch(() => null);
        } catch (err) {
          if (/** @type {any} */ (err)?.status) throw err;
        }
        if (res?.ok && data) {
          if (answer && choice) {
            const picks = savedPicks();
            delete picks.chats[sid];
            writePicks();
          }
          noteChoiceSent(sid, choice);
          stateEpoch += 1;
          const fits = Array.isArray(data.messages) && takeChatReply(sid, data, rev);
          if (sid === sessionId) {
            lastStateAt = Date.now();
            if (fits) showCopy();
            if (!fits || !data.rev) pollState().catch(() => {});
          }
          break;
        }
        // Another tab or device resumed it already, or this tab did and lost the answer.
        if (data?.code === "resume_gone" || data?.code === "block_gone") {
          if (sid === sessionId) await pollState().catch(() => {});
          break;
        }
        if (data && res.status < 502) {
          noteModelRefusal(data, sid, choice);
          words = data.error || "Something went wrong.";
          break;
        }
        if (attempt >= RESEND_MS.length) throw new Error("no answer");
        await new Promise((r) => window.setTimeout(r, RESEND_MS[attempt]));
      }
    } catch (err) {
      console.error("[home-chat] resume", err);
      words = "Could not reach the personal agent. Is the Mac API running?";
    } finally {
      resuming.delete(id);
    }
    if (sid !== sessionId) return;
    if (words) appendBubble("assistant", words, { notice: true });
    else renderMessagesDom({ forceScroll: true });
  }

  function openChat() {
    if (state() !== "closed") return;
    showHistory({ focus: true });
    if (sending || (sessionId && messages.length)) {
      pollState().catch(() => {});
    }
  }

  /**
   * Chats whose agent has not started. The server says so when one is opened,
   * and starting takes about two seconds, so that begins with the first letter
   * typed instead of with Send. Reading a chat never starts one.
   * @type {Set<string>}
   */
  const coldChats = new Set();

  function noteCold(sid, data) {
    if (data.cold === true) coldChats.add(sid);
    else coldChats.delete(sid);
  }

  function warmOnTyping(composer) {
    if (composer.role !== "thread" || !sessionId || mainBusy) return;
    if (!String(composer.input?.value || "").trim() || !coldChats.delete(sessionId)) return;
    window.YanMacApi?.macFetch(`${API}/agent/warm`, {
      method: "POST",
      json: { sessionId },
      timeoutMs: 30_000,
    }).catch(() => {});
  }

  /** Hide every chat view. The thread stays in history and keeps running. */
  function closeAllChats() {
    viewGen += 1;
    composers.forEach((composer) => resetComposer(composer));
    showThread = false;
    showingHistory = false;
    persistLocal();
    setState("closed");
  }

  /** Hide the open chat. History stays up and goes full width. */
  function closeThreadPanel() {
    viewGen += 1;
    showHistory({ focus: true });
  }

  launcher?.addEventListener(
    "click",
    (event) => {
      if (!event.shiftKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      showHistory();
    },
    true
  );

  launcher?.addEventListener("click", (event) => {
    event.preventDefault();
    openChat();
  });

  root.addEventListener("click", (event) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const a = event.target?.closest?.("a");
    if (!a || !root.contains(a)) return;
    const href = a.getAttribute("href") || "";
    if (!window.__homeNavigatePath?.(href)) return;
    event.preventDefault();
    event.stopPropagation();
  });

  closeAllBtns.forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeAllChats();
    });
  });

  closeThreadBtns.forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!backToParent()) closeThreadPanel();
    });
  });

  let sendHoldTimer = null;
  let sendHoldArmed = false;
  let sendHoldConsumed = false;
  /** Pointer that started the send-button hold. Null during an Enter hold. */
  let sendHoldPointerId = null;
  let enterHoldActive = false;
  /** @type {ReturnType<typeof bindComposer>|null} */
  let enterComposer = null;

  function clearSendHold() {
    if (sendHoldTimer) {
      window.clearTimeout(sendHoldTimer);
      sendHoldTimer = null;
    }
    sendHoldArmed = false;
    sendHoldPointerId = null;
    threadComposer.sendBtn?.classList.remove("is-interrupt-armed");
  }

  function startSendHold(pointerId) {
    sendHoldConsumed = false;
    clearSendHold();
    if (pointerId != null) sendHoldPointerId = pointerId;
    sendHoldTimer = window.setTimeout(() => {
      sendHoldTimer = null;
      if (!mainBusy) return;
      sendHoldArmed = true;
      threadComposer.sendBtn?.classList.add("is-interrupt-armed");
    }, HOLD_MS);
  }

  function finishInterruptHold(event) {
    const armed = sendHoldArmed && mainBusy;
    clearSendHold();
    if (!armed) return false;
    event.preventDefault();
    event.stopPropagation();
    sendHoldConsumed = true;
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([40, 35, 90]);
    }
    sendMessage(threadComposer.input?.value, {
      interrupt: true,
      composer: threadComposer,
    });
    return true;
  }

  function onEnterKeyup(event) {
    if (event.key !== "Enter" || !enterHoldActive) return;
    const composer = enterComposer || threadComposer;
    enterHoldActive = false;
    enterComposer = null;
    event.preventDefault();
    if (composer.role === "thread" && finishInterruptHold(event)) return;
    sendMessage(composer.input?.value, { composer });
  }

  for (const composer of composers) {
    const { form, input, sendBtn } = composer;
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (event.shiftKey) return;
      if (composer.role === "thread" && sendHoldConsumed) {
        sendHoldConsumed = false;
        return;
      }
      sendMessage(input?.value, { composer });
    });

    // The textarea is one line tall in a much taller pill. A press anywhere
    // on the open pill that isn't a control puts the caret in the field.
    const pillTapTarget = (event) =>
      root.classList.contains("is-open") &&
      input &&
      !event.target?.closest?.(
        "button, a, textarea, input, select, [role='button'], .yan-chat-attach-chips",
      );
    const focusFromPill = () => {
      if (document.activeElement === input) return;
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange?.(end, end);
    };
    composer.pill?.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || !pillTapTarget(event)) return;
      // Default mousedown on a non-focusable box would blur the field again.
      event.preventDefault();
      focusFromPill();
    });
    composer.pill?.addEventListener("click", (event) => {
      if (pillTapTarget(event)) focusFromPill();
    });

    input?.addEventListener("input", () => {
      syncComposerSize(composer);
      onComposerEdit(composer);
      warmOnTyping(composer);
    });

    input?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!desktopEnterSends()) return;
      event.preventDefault();
      if (event.repeat) return;
      enterHoldActive = true;
      enterComposer = composer;
      if (composer.role === "thread") startSendHold();
    });

    input?.addEventListener("keyup", onEnterKeyup);

    input?.addEventListener("blur", () => {
      if (!enterHoldActive || enterComposer !== composer) return;
      enterHoldActive = false;
      enterComposer = null;
      sendHoldConsumed = false;
      clearSendHold();
    });

    input?.addEventListener("paste", (event) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      /** @type {File[]} */
      const files = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length) return;
      event.preventDefault();
      addFiles(composer, files);
    });

    if (composer.role !== "thread") continue;

    sendBtn?.addEventListener("pointerdown", (event) => {
      if (event.button && event.button !== 0) return;
      if (event.shiftKey) return;
      startSendHold(event.pointerId);
    });

    sendBtn?.addEventListener("contextmenu", (event) => {
      event.preventDefault();
    });

    sendBtn?.addEventListener(
      "click",
      (event) => {
        if (!event.shiftKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleHistory();
      },
      true
    );
  }

  const QUEUE_HOLD_MOVE_PX = 12;

  function applyQueueHoldChrome() {
    if (!messagesEl) return;
    for (const el of messagesEl.querySelectorAll(":scope > .yan-chat-turn.is-interrupt-armed")) {
      el.classList.remove("is-interrupt-armed");
    }
    const turn = heldQueuedTurn();
    if (queueHold?.armed && turn) turn.classList.add("is-interrupt-armed");
  }

  function heldQueuedTurn() {
    if (!messagesEl || !queueHold) return null;
    const queued = [...messagesEl.querySelectorAll(":scope > .yan-chat-turn--queued")];
    if (queueHold.queueId) {
      return queued.find((el) => el.dataset.queueId === queueHold.queueId) || null;
    }
    const turn = queued[queueHold.index] || null;
    if (!turn) return null;
    const text = turn.querySelector(".yan-chat-bubble-in")?.textContent || "";
    if (text !== queueHold.content) return null;
    return turn;
  }

  function endQueueHold() {
    if (queueHold?.timer) window.clearTimeout(queueHold.timer);
    queueHold = null;
    applyQueueHoldChrome();
  }

  function resolveHeldQueueId(hold) {
    const queued = messages.filter((m) => m && m.queued);
    if (hold.queueId) {
      return queued.some((m) => m.queueId === hold.queueId) ? hold.queueId : "";
    }
    const msg = queued[hold.index];
    if (!msg || String(msg.content || "") !== hold.content) return "";
    return msg.queueId ? String(msg.queueId) : "";
  }

  function maybeFlushPendingQueueInterrupt() {
    if (!pendingQueueInterrupt || promotingQueueId) return;
    const queued = messages.filter((m) => m && m.queued);
    const msg = queued[pendingQueueInterrupt.index];
    if (!msg || String(msg.content || "") !== pendingQueueInterrupt.content) {
      pendingQueueInterrupt = null;
      return;
    }
    if (!msg.queueId) return;
    const queueId = String(msg.queueId);
    pendingQueueInterrupt = null;
    promoteQueued(queueId);
  }

  function promoteQueuedLocally(queueId) {
    const index = messages.findIndex((m) => m && m.queued && m.queueId === queueId);
    if (index < 0) return false;
    const [msg] = messages.splice(index, 1);
    delete msg.queued;
    delete msg.queueId;
    const firstQueued = messages.findIndex((m) => m && m.queued);
    if (firstQueued < 0) messages.push(msg);
    else messages.splice(firstQueued, 0, msg);
    renderMessagesDom();
    persistLocal();
    return true;
  }

  async function promoteQueued(queueId) {
    const id = String(queueId || "").trim();
    if (!id || promotingQueueId || !sessionId || !window.YanMacApi) return;
    const previous = messages.map((m) => ({ ...m }));
    if (!promoteQueuedLocally(id)) return;
    promotingQueueId = id;
    const sid = sessionId;
    const rev = revOf(sid);
    try {
      const res = await window.YanMacApi.macFetch(`${API}/agent/interrupt-queued`, {
        method: "POST",
        json: { sessionId: sid, queueId: id, rev },
        timeoutMs: 120_000,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) {
        await pollState().catch(() => {});
        return;
      }
      if (!res.ok) {
        messages = previous;
        renderMessagesDom();
        persistLocal();
        appendBubble("assistant", data.error || "Could not interrupt with that message.");
        return;
      }
      stateEpoch += 1;
      const fits = Array.isArray(data.messages) && takeChatReply(sid, data, rev);
      if (sid !== sessionId) return;
      if (fits && data.rev) {
        lastStateAt = Date.now();
        showCopy();
        return;
      }
      if (fits) applyServerMessages(chatCopies.get(sid).rows);
      setBusy(true);
      startPolling();
      await pollState();
    } catch (err) {
      console.error("[home-chat] interrupt queued", err);
      messages = previous;
      renderMessagesDom();
      persistLocal();
      appendBubble(
        "assistant",
        "Could not reach the personal agent. Is the Mac API running?"
      );
    } finally {
      promotingQueueId = "";
    }
  }

  function onQueuePointerDown(event) {
    if (event.button && event.button !== 0) return;
    const turn = event.target?.closest?.(".yan-chat-turn--queued");
    if (!turn || !messagesEl?.contains(turn)) return;
    const queuedTurns = [...messagesEl.querySelectorAll(":scope > .yan-chat-turn--queued")];
    const index = queuedTurns.indexOf(turn);
    if (index < 0) return;
    const msg = messages.filter((m) => m && m.queued)[index];
    if (!msg) return;
    endQueueHold();
    const pointerId = event.pointerId;
    queueHold = {
      pointerId,
      index,
      content: String(msg.content || ""),
      queueId: msg.queueId ? String(msg.queueId) : "",
      startX: event.clientX,
      startY: event.clientY,
      armed: false,
      timer: window.setTimeout(() => {
        if (!queueHold || queueHold.pointerId !== pointerId) return;
        queueHold.armed = true;
        queueHold.timer = null;
        applyQueueHoldChrome();
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(18);
        }
      }, HOLD_MS),
    };
  }

  function onQueuePointerMove(event) {
    if (!queueHold || event.pointerId !== queueHold.pointerId) return;
    const dx = event.clientX - queueHold.startX;
    const dy = event.clientY - queueHold.startY;
    if (dx * dx + dy * dy > QUEUE_HOLD_MOVE_PX * QUEUE_HOLD_MOVE_PX) endQueueHold();
  }

  function onQueuePointerUp(event) {
    if (!queueHold || event.pointerId !== queueHold.pointerId) return;
    const hold = queueHold;
    const armed = hold.armed;
    endQueueHold();
    if (!armed) return;
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([40, 35, 90]);
    }
    const queueId = resolveHeldQueueId(hold);
    if (queueId) promoteQueued(queueId);
    else pendingQueueInterrupt = { index: hold.index, content: hold.content };
  }

  function onSendHoldRelease(event) {
    if (sendHoldPointerId == null) return;
    // touchend has no pointerId. Safari's touch identifier is not the pointer
    // id, so a touchend for this hold must still count.
    if (event.pointerId != null && event.pointerId !== sendHoldPointerId) return;
    finishInterruptHold(event);
  }

  // pointerup on the button is not enough: the finger leaves the circle, and
  // iOS Safari fires pointercancel mid-hold then touchend on lift. Ending on
  // cancel made the hold die before it could arm.
  window.addEventListener("pointerup", onSendHoldRelease);
  window.addEventListener("touchend", onSendHoldRelease);

  messagesEl?.addEventListener("pointerdown", onQueuePointerDown);
  window.addEventListener("pointermove", onQueuePointerMove);
  window.addEventListener("pointerup", onQueuePointerUp);
  window.addEventListener("touchend", () => {
    if (!queueHold) return;
    // Same as send: Safari's touch identifier is not the pointer id, and
    // pointerup may never follow pointercancel. Lift still counts.
    onQueuePointerUp({ pointerId: queueHold.pointerId });
  });
  messagesEl?.addEventListener("contextmenu", (event) => {
    const turn = event.target?.closest?.(".yan-chat-turn--queued");
    if (!turn || !messagesEl.contains(turn)) return;
    event.preventDefault();
  });

  historyComposer.sendBtn?.addEventListener(
    "click",
    (event) => {
      if (!event.shiftKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleHistory();
    },
    true
  );

  /** @param {Element|null|undefined} row */
  function historyRowRef(row) {
    if (!row) return null;
    const el = /** @type {HTMLElement} */ (row);
    return {
      sid: el.dataset.sessionId || "",
      draftId: el.dataset.draftId || "",
      pending: el.dataset.pending === "1",
    };
  }

  historyEl?.addEventListener("pointerdown", (event) => {
    if (event.button && event.button !== 0) return;
    historyPointerRow = historyRowRef(event.target.closest?.(".yan-chat-history-row"));
  });
  historyEl?.addEventListener("pointercancel", () => {
    historyPointerRow = null;
  });
  historyEl?.addEventListener("click", (event) => {
    const ref =
      historyPointerRow || historyRowRef(event.target.closest?.(".yan-chat-history-row"));
    historyPointerRow = null;
    if (!ref) return;
    if (ref.sid) openHistoryChat(ref.sid);
    else if (ref.pending) showPendingThread();
    else if (ref.draftId) openDraft(ref.draftId);
  });

  window.addEventListener("keyup", onEnterKeyup);

  // Drag-and-drop onto either composer or its panel.
  function isFileDrag(event) {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return [...types].includes("Files");
  }

  function composerFromNode(node) {
    if (!(node instanceof Node)) return null;
    for (const composer of composers) {
      if (composer.column.hidden) continue;
      if (composer.column.contains(node)) return composer;
    }
    return null;
  }

  function filesFromDrop(event) {
    const dt = event.dataTransfer;
    if (!dt) return [];
    if (dt.files?.length) return Array.from(dt.files);
    const files = [];
    for (const item of dt.items || []) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    return files;
  }

  /** @type {HTMLElement|null} */
  let dropTarget = null;

  /** The one box (input pill or the panel above it) under the drag. */
  function dropBox(node) {
    const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
    const box = el?.closest?.(".yan-chat-pill, .yan-chat-panel");
    return box && composerFromNode(box) ? /** @type {HTMLElement} */ (box) : null;
  }

  function setDropTarget(el) {
    if (dropTarget === el) return;
    dropTarget?.classList.remove("is-drop-target");
    dropTarget = el;
    dropTarget?.classList.add("is-drop-target");
  }

  function onDragEnter(event) {
    const composer = composerFromNode(event.target);
    if (!isFileDrag(event) || !composer) return;
    event.preventDefault();
    setDropTarget(dropBox(event.target));
    if (state() === "closed") openChat();
  }

  function onDragOver(event) {
    const composer = composerFromNode(event.target);
    if (!isFileDrag(event) || !composer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropTarget(dropBox(event.target));
  }

  function onDragLeave(event) {
    if (!isFileDrag(event)) return;
    setDropTarget(dropBox(event.relatedTarget));
  }

  function onDrop(event) {
    setDropTarget(null);
    const composer = composerFromNode(event.target);
    if (!composer) return;
    const files = filesFromDrop(event);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (state() === "closed") openChat();
    addFiles(composer, files);
    composer.input?.focus({ preventScroll: true });
  }

  for (const composer of composers) {
    [composer.pill, composer.panel].filter(Boolean).forEach((el) => {
      el.addEventListener("dragenter", onDragEnter);
      el.addEventListener("dragover", onDragOver, true);
      el.addEventListener("dragleave", onDragLeave);
      el.addEventListener("drop", onDrop, true);
    });
  }
  window.addEventListener("drop", () => setDropTarget(null), true);
  window.addEventListener("dragend", () => setDropTarget(null));

  /**
   * Background tabs throttle timers and can lose SSE events, so a finished run
   * kept its orb and beam until reload. Ask the server again on return.
   */
  let lastResyncAt = 0;
  function resyncChat() {
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    if (now - lastResyncAt < 1000) return;
    lastResyncAt = now;
    if (sessionId) pollState().catch(() => {});
    if (sending) startPolling();
    refreshChats().catch(() => {});
    if (state() !== "closed") wantModelOptions(MODEL_STALE_MS);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushAllDraftsKeepalive();
      saveCopies({ list: true });
    } else resyncChat();
  });
  window.addEventListener("pagehide", flushAllDraftsKeepalive);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resyncChat();
  });
  window.addEventListener("focus", resyncChat);
  window.addEventListener("online", resyncChat);

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || state() === "closed") return;
    if (!backToParent()) closeAllChats();
  });

  window.addEventListener(
    "resize",
    (() => {
      let t;
      return () => {
        if (state() !== "closed") syncLayout();
        syncComposerSize();
        if (state() === "closed") return;
        clearTimeout(t);
        t = setTimeout(scheduleGlassRefresh, 120);
      };
    })()
  );

  /**
   * Boot only. Adopts the server's active chat (or the local copy).
   * @returns {Promise<boolean>} true once the server answered, even with no chat
   */
  async function resumeFromServer() {
    if (!window.YanMacApi || bootResumeDone) return false;
    const gen = viewGen;
    const blocked = () =>
      gen !== viewGen || bootResumeDone || freshSendsInFlight > 0 || Boolean(sessionId);
    if (blocked()) return false;
    const local = loadLocal();
    const localSid = typeof local?.sessionId === "string" ? local.sessionId : "";
    const rev = revOf(localSid);
    const readies = streamReadies;
    try {
      const res = await window.YanMacApi.macFetch(
        `${API}/agent/active?rev=${encodeURIComponent(rev)}`,
        { method: "GET", timeoutMs: 15_000 }
      );
      const data = await res.json().catch(() => ({}));
      if (blocked()) return false;
      if (res.ok && data.sessionId) {
        const sid = String(data.sessionId);
        sessionId = sid;
        stateEpoch += 1;
        lastStateAt = Date.now();
        // The rev was of the chat open here last, which can be another one now.
        const fits =
          sid === localSid || !(data.unchanged || data.keep)
            ? takeChatReply(sid, data, sid === localSid ? rev : "")
            : false;
        if (fits) showCopy();
        noteCold(sid, data);
        preferPanel = messages.length > 0;
        persistLocal();
        if (!fits || readies !== streamReadies) pollState().catch(() => {});
        else readMissed(sid);
        return true;
      }
      if (res.ok) return true;
    } catch {
      /* fall through to local */
    }

    if (blocked()) return false;
    if (!local) return false;
    if (localSid) {
      sessionId = localSid;
      messages = localMessages(chatCopies.get(localSid)?.rows || []);
      preferPanel = Boolean(local.preferPanel) || messages.length > 0;
      renderMessagesDom();
    }
    if (sessionId) {
      try {
        await pollState();
      } catch {
        /* ignore */
      }
    }
    return Boolean(sessionId || messages.length);
  }

  window.__homeChatAttachFiles = (files) => {
    const composer = !threadCol.hidden ? threadComposer : historyComposer;
    addFiles(composer, files);
    if (state() === "closed") showHistory({ focus: true });
  };

  composers.forEach((composer) => ensureChipsEl(composer));
  setState("closed");

  /**
   * What one live event needs. `list` is "now", "soon" or "".
   * @param {Record<string, unknown>} p
   * @returns {{ poll: boolean, list: string }}
   */
  function planForEvent(p) {
    const source = String(p.source || "");
    const path = String(p.path || "").replace(/^\.?\//, "");
    // app.js's 45s tick, or a stream that was down: anything may have changed.
    if ((!source && !path) || source === "reconnect") return { poll: true, list: "now" };
    if (source === "agent") return planForAgentEvent(p);
    if (source === "drafts") {
      return { poll: false, list: isOwnDraftEcho(String(p.draftId || "")) ? "" : "now" };
    }
    if (path.startsWith(".chat-drafts")) {
      const own = [...ownDraftWrites.keys()].some((id) => isOwnDraftEcho(id) && path.includes(id));
      return { poll: false, list: own ? "" : "now" };
    }
    if (path.startsWith(".chat-history")) {
      // Every bubble save fires one of these next to its agent event. A new
      // title comes this way too, so the list still catches up shortly after.
      const echo = Date.now() - lastAgentEventAt < AGENT_SAVE_ECHO_MS;
      return { poll: !echo, list: echo ? "soon" : "now" };
    }
    // The server keeps one file name per burst, so a chat save can hide behind another.
    return { poll: false, list: "soon" };
  }

  /** Patch the one row an agent event names, and say what still needs a request. */
  function planForAgentEvent(p) {
    const now = Date.now();
    lastAgentEventAt = now;
    const sid = String(p.sessionId || "");
    const status = String(p.status || "");
    const open = Boolean(sid) && sid === sessionId;
    const poll = open || !sid || (!sessionId && !bootResumeDone);
    const row = sid ? lastChats.find((c) => c && c.sessionId === sid) : null;
    if (sid) {
      for (const [key, seen] of agentEvents) {
        if (now - seen.at > 60_000) agentEvents.delete(key);
      }
      if (status !== "read") agentEvents.set(sid, { at: now, status });
    }
    if (!row) return { poll, list: "now" };
    if (status === "read") {
      // JYPE sends every member's reads to everyone, and does not say whose.
      if (String(p.workspace || "") === "jype") return { poll: false, list: "now" };
      row.unread = false;
      renderHistoryList();
      return { poll: false, list: "" };
    }
    if (status !== "running") {
      // Opening a chat sends "idle" too. Only an ended run needs the list now.
      const ended = row.working || status === "stopped" || (open && sending);
      return { poll, list: ended ? "now" : "soon" };
    }
    const label = String(p.workingLabel || "");
    // A label change alone does not save the chat, so it does not move the row.
    if (!row.working || !label) row.updated = String(p.at || new Date(now).toISOString());
    row.working = true;
    if (open && label && mainBusy) setBusyLabel(label);
    renderHistoryList();
    syncBeams();
    return { poll, list: "" };
  }

  /** False when an idle event is only a chat being opened or read, not a finished run. */
  window.__homeChatRunEnded = (sid) => {
    const id = String(sid || "");
    if (!id || !historyLoaded) return true;
    if (id === sessionId && sending) return true;
    const row = lastChats.find((c) => c && c.sessionId === id);
    return !row || Boolean(row.working);
  };

  // Instant updates via the same home SSE / 45s poll path as the dashboard.
  // One draft save fires two events (route + file watch), so collapse bursts.
  let chatRefreshTimer = 0;
  let chatRefreshPoll = false;
  let chatRefreshList = false;
  let listSoonTimer = 0;
  window.__homeChatRefresh = (payload) => {
    // A sync stream brings chat changes as their own events, and `ready` after
    // a reconnect. The slow reads have their own timer below.
    if (streamSyncs || (streamForwards && payload?.source === "reconnect")) return;
    const plan = planForEvent(payload && typeof payload === "object" ? payload : {});
    // Nobody is looking. resyncChat refreshes everything when the tab comes back.
    if (document.visibilityState === "hidden") return;
    if (plan.list === "soon" && !listSoonTimer) {
      const wait = Math.max(250, LIST_SOON_MS - (Date.now() - lastListAt));
      const armedAt = Date.now();
      listSoonTimer = window.setTimeout(() => {
        listSoonTimer = 0;
        if (document.visibilityState === "hidden") return;
        // Something else refreshed the list after this event.
        if (lastListAt > armedAt + AGENT_SAVE_ECHO_MS) return;
        refreshChats().catch(() => {});
      }, wait);
    }
    if (!plan.poll && plan.list !== "now") return;
    chatRefreshPoll ||= plan.poll;
    chatRefreshList ||= plan.list === "now";
    window.clearTimeout(chatRefreshTimer);
    chatRefreshTimer = window.setTimeout(() => {
      chatRefreshTimer = 0;
      const poll = chatRefreshPoll;
      const list = chatRefreshList;
      chatRefreshPoll = false;
      chatRefreshList = false;
      if (poll && sessionId) pollState().catch(() => {});
      else if (poll && !bootResumeDone) resumeFromServer().catch(() => {});
      if (list) refreshChats().catch(() => {});
    }, 250);
  };

  /**
   * The slow backstop. A reply that lands after its turn is only found by
   * reading, and a page without a stream has nothing else.
   */
  window.setInterval(() => {
    if (!workerSyncs || document.visibilityState === "hidden") return;
    const now = Date.now();
    if (sessionId && now - lastStateAt >= SYNC_POLL_MS) pollState().catch(() => {});
    const watching = historyShowing() || typeof window.__homeStreamHealthy === "function";
    if (watching && historyLoaded && !streamHealthy() && now - lastListAt >= LIST_NO_STREAM_MS) {
      refreshChats().catch(() => {});
    }
  }, 10_000);

  function chatDeepLinkId() {
    try {
      const id = new URLSearchParams(window.location.search).get("chat") || "";
      return /^[a-zA-Z0-9._-]{8,80}$/.test(id) ? id : "";
    } catch {
      return "";
    }
  }

  // Resume after auth/email is available (app.js boot). Retry briefly.
  // ?chat=<sessionId> opens that thread (dashboard scheduled-agent cards).
  let resumeAttempts = 0;
  const deepChat = chatDeepLinkId();
  const resumeKick = () => {
    resumeAttempts += 1;
    // The closed circle needs the chat list to know if anything is running.
    if (!historyLoaded && window.YanMacApi) refreshChats().catch(() => {});
    if (!modelOptions.has("")) loadModelOptions(null);
    if (deepChat) {
      if (!window.YanMacApi) {
        if (resumeAttempts < 8) window.setTimeout(resumeKick, 400);
        return;
      }
      openHistoryChat(deepChat, { quiet: resumeAttempts < 8 }).catch(() => {
        if (resumeAttempts < 8) window.setTimeout(resumeKick, 400);
      });
      return;
    }
    if (bootResumeDone) return;
    resumeFromServer()
      .catch(() => false)
      .then((answered) => {
        if (bootResumeDone) return;
        if (answered || resumeAttempts >= 8) {
          bootResumeDone = true;
          return;
        }
        window.setTimeout(resumeKick, 400);
      });
  };
  /** Signed out, every try would be one more Vercel call that can only fail. */
  const firstKick = async () => {
    const session = await Promise.resolve(window.__ylSession).catch(() => null);
    if (session?.ok && session.data?.authenticated === false) return;
    await savedReady;
    if (session?.ok && session.data?.authenticated) {
      await restoreUnsent(String(session.data.email || "").trim().toLowerCase());
    }
    resumeKick();
  };
  if (document.readyState === "complete") {
    window.setTimeout(firstKick, 200);
  } else {
    window.addEventListener("load", () => window.setTimeout(firstKick, 200));
  }
})();
