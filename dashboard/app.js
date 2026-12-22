(function () {
  const LOGIN_FLAG = "yl_login_recorded";

  const stages = {
    loading: document.getElementById("stage-loading"),
    login: document.getElementById("stage-login"),
    denied: document.getElementById("stage-denied"),
    full: document.getElementById("stage-full"),
  };

  const listEl = document.getElementById("dash-list");
  const loginListEl = document.getElementById("login-list");
  const actionsEl = document.getElementById("action-list");
  const futureEl = document.getElementById("future-agent-list");
  const appDevicesEl = document.getElementById("app-device-list");
  let futureKey = "";
  let devicesKey = "";
  let futurePoll = null;
  const agentsEl = document.getElementById("dash-agents");
  let userEmail = "";
  const shown = { actions: [], future: [], chats: [], devices: [] };

  function clipLine(value, max) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (text.length <= max) return text;
    return text.slice(0, max - 1) + "…";
  }

  function dashboardScreen() {
    const lines = [
      "Page: Dashboard. One page, no subpage.",
      "Sections on screen: Actions, Scheduled agents, Agents graph, App, Chat log.",
    ];
    lines.push("Agent graph:");
    for (const band of AGENT_BANDS) {
      const names = band.items
        .filter((item) => item.name)
        .map((item) => item.name + (item.optional ? " (can skip)" : ""))
        .join(", ");
      if (names) lines.push(`- ${band.time}: ${names}`);
    }
    lines.push("Actions:");
    if (!shown.actions.length) lines.push("- none");
    for (const entry of shown.actions.slice(0, 12)) {
      lines.push(
        `- ${shortWhen(entry)} ${entry.agentName || entry.agent || ""}: ${clipLine(entry.summary, 180)}`
      );
    }
    lines.push("Scheduled agents:");
    if (!shown.future.length) lines.push("- none");
    for (const entry of shown.future.slice(0, 12)) {
      const when = entry.status === "running" ? "Running" : entry.when || "";
      lines.push(
        `- ${when} ${entry.workspaceLabel || ""}: ${clipLine(entry.prompt || entry.title, 180)}`
      );
    }
    lines.push("App:");
    if (!shown.devices.length) lines.push("- none");
    for (const device of shown.devices) {
      lines.push(
        `- ${device.label || device.slot || ""}: ${device.statusLabel || ""} ${clipLine(device.detail, 180)}`
      );
    }
    lines.push("Chat log:");
    if (!shown.chats.length) lines.push("- none");
    for (const entry of shown.chats.slice(0, 8)) {
      lines.push(`- ${shortWhen(entry)} user: ${clipLine(entry.user, 160)}`);
      if (entry.assistant) lines.push(`  assistant: ${clipLine(entry.assistant, 160)}`);
    }
    return lines.join("\n").slice(0, 3500);
  }

  window.__homeUserEmail = () => userEmail;
  window.__homeUiContext = () => ({
    client: "web",
    path: window.location.pathname + window.location.search,
    view: "dashboard",
    site: "dashboard",
    title: "Dashboard",
    screen: dashboardScreen(),
  });

  const AGENT_BANDS = [
    {
      time: "every 5m",
      items: [
        {
          id: "life-state",
          name: "Life state",
          model: "gpt-oss 20b",
          kind: "clock",
        },
      ],
    },
    {
      time: "hourly",
      items: [
        {
          id: "home-agent",
          name: "Home agent",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "new assignment",
      items: [
        {
          id: "canvas-assignment",
          name: "Canvas assignment",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "every 4h",
      items: [
        {
          id: "compose-4h",
          name: "Location compose",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "01:00",
      items: [
        {
          id: "compose-0100",
          name: "Location compose",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true },
        {
          id: "enrichment",
          name: "Location enrichment",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { gap: true },
        {
          id: "takeaways",
          name: "Health takeaways",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        {
          id: "canvas",
          name: "Canvas LMS sync",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "01:30",
      items: [
        {
          id: "titles",
          name: "Chat title refresh",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
        {
          id: "life-state-cleanup",
          name: "Life-state cleanup",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "02:30",
      items: [
        {
          id: "triage",
          name: "Nightly triage",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true },
        {
          id: "entities",
          name: "Nightly entities",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { edge: true },
        {
          id: "synthesis",
          name: "Nightly synthesis",
          model: "Opus 5.6 high",
          kind: "after",
        },
        { edge: true },
        {
          id: "actions",
          name: "Nightly actions",
          model: "Sonnet 5.6 medium",
          kind: "after",
          optional: true,
        },
        { edge: true },
        {
          id: "lint",
          name: "Nightly lint",
          model: "Haiku 5.5 medium",
          kind: "after",
        },
      ],
    },
    {
      time: "03:00",
      items: [
        {
          id: "location-brain",
          name: "Location brain",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true, wait: true },
        {
          id: "health-brain",
          name: "Health brain",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true, wait: true },
        {
          id: "fact-check",
          name: "Nightly fact-check",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
      ],
    },
    {
      time: "04:00",
      items: [
        {
          id: "ap-study",
          name: "AP study",
          model: "Opus 5.6 high",
          kind: "clock",
        },
      ],
    },
    {
      time: "06:00",
      items: [
        {
          id: "briefing-news",
          name: "Daily news",
          model: "Opus 5.6 high",
          kind: "clock",
        },
        { edge: true },
        {
          id: "briefing-recap",
          name: "Agent recap",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { edge: true },
        {
          id: "briefing-unslop",
          name: "Unslop",
          model: "Haiku 5.5 medium",
          kind: "after",
        },
      ],
    },
    {
      time: "message or email",
      items: [
        {
          id: "jev-calendar",
          name: "Jev",
          model: "yes or no",
          kind: "clock",
        },
        { edge: true },
        {
          id: "calendar-on-demand",
          name: "Calendar or todo",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
      ],
    },
    {
      time: "you @agent",
      items: [
        {
          id: "you-mention",
          name: "iMessage or Teams",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "someone @agent",
      items: [
        {
          id: "guest-agent",
          name: "Guest",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "@agentg",
      items: [
        {
          id: "agentg",
          name: "Guest",
          model: "off, use @agent+",
          kind: "clock",
        },
      ],
    },
    {
      time: "your chat",
      items: [
        {
          id: "personal",
          name: "Personal agent",
          model: "Opus 5.6 high",
          kind: "clock",
        },
      ],
    },
    {
      time: "JYPE site",
      items: [
        {
          id: "jype",
          name: "JYPE agent",
          model: "Opus 5.6 high",
          kind: "clock",
        },
      ],
    },
    {
      time: "fitness",
      items: [
        {
          id: "fitness",
          name: "Fitness",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
      ],
    },
    {
      time: "public question",
      items: [
        {
          id: "public-faq",
          name: "Site FAQ",
          model: "GPT-OSS 20b",
          kind: "clock",
        },
      ],
    },
    {
      time: "after a reply",
      items: [
        {
          id: "brain-extraction",
          name: "Brain extraction",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
  ];

  function show(name) {
    Object.keys(stages).forEach((key) => {
      const el = stages[key];
      if (!el || key === "loading") return;
      el.hidden = key !== name;
    });
    const loading = stages.loading;
    if (name === "loading") {
      if (loading) {
        loading.classList.remove("is-leaving");
        loading.hidden = false;
      }
    } else if (loading && !loading.hidden && typeof window.ylHideLoader === "function") {
      window.ylHideLoader();
    } else if (loading) {
      loading.hidden = true;
    }
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function shortWhen(entry) {
    const raw = entry.when || entry.utc || "";
    if (!raw) return "";
    // "Wed, Jul 29, 2026 · 9:05:12 PM PDT" → "Jul 29 · 9:05 PM"
    const m = String(raw).match(
      /([A-Za-z]{3})\s+(\d{1,2}),\s+\d{4}\s*·\s*(\d{1,2}:\d{2})(?::\d{2})?\s*(AM|PM)/
    );
    if (m) return `${m[1]} ${m[2]} · ${m[3]} ${m[4]}`;
    return String(raw);
  }

  function entryKey(entry, index) {
    return [entry.utc || "", entry.session || "", entry.turn ?? "", index].join(
      "|"
    );
  }

  function renderChatEntry(entry, index) {
    const id = `lg-chat-${index}`;
    return `<li
      class="dash-entry"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(entryKey(entry, index))}"
    >
      <div class="dash-entry-in">
        <p class="dash-when">${escapeHtml(shortWhen(entry))}</p>
        <pre class="dash-text">${escapeHtml(entry.user || "")}</pre>
        <pre class="dash-text is-assistant">${escapeHtml(entry.assistant || "")}</pre>
      </div>
    </li>`;
  }

  function renderActionEntry(entry, index) {
    const id = `lg-action-${index}`;
    return `<li
      class="dash-entry dash-action"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(`${entry.utc || ""}|${entry.kind || ""}|${index}`)}"
    >
      <div class="dash-entry-in">
        <p class="dash-when">${escapeHtml(shortWhen(entry))}</p>
        <p class="dash-action-agent">${escapeHtml(entry.agentName || entry.agent || "")}</p>
        <p class="dash-action-line">${escapeHtml(entry.summary || "")}</p>
      </div>
    </li>`;
  }

  function renderEmptyAction() {
    return `<li
      class="dash-entry dash-action is-empty"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="lg-action-empty"
    >
      <div class="dash-entry-in">
        <p class="dash-action-line">No actions yet</p>
      </div>
    </li>`;
  }

  function renderLoginEntry(entry, index) {
    const email = entry.email || "";
    const id = `lg-login-${index}`;
    return `<li
      class="dash-login"
      data-liquid-glass="rounded"
      data-lg-radius="22"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(`${entry.utc || ""}|${email}|${index}`)}"
      title="${escapeHtml(entry.when || "")}"
    ><span>${escapeHtml(email)}</span></li>`;
  }

  function resetRailScroll(el) {
    if (!el) return;
    el.scrollLeft = 0;
  }

  function renderChats(entries) {
    shown.chats = Array.isArray(entries) ? entries : [];
    if (!listEl) return;
    listEl.innerHTML = shown.chats.map(renderChatEntry).join("");
    resetRailScroll(listEl);
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function renderAgentItem(item) {
    if (item.gap) return `<span class="dash-agent-gap" aria-hidden="true"></span>`;
    if (item.edge) {
      const wait = item.wait ? " is-wait" : "";
      return `<span class="dash-agent-edge${wait}" aria-hidden="true"></span>`;
    }
    const clock = item.kind === "clock";
    const optional = item.optional ? " is-optional" : "";
    const kindClass = clock ? "dash-agent--clock" : "dash-agent--after";
    const radius = clock ? "" : ' data-lg-radius="22"';
    return `<article class="dash-agent ${kindClass}${optional}" data-liquid-glass="${
      clock ? "circle" : "rounded"
    }"${radius} data-filter-id="lg-agent-${escapeHtml(item.id)}">
      <p class="dash-agent-name">${escapeHtml(item.name)}</p>
      <p class="dash-agent-model">${escapeHtml(item.model)}</p>
    </article>`;
  }

  /** DAILY_BRIEFING_RUNNER=grokbot on the Mac: the 06:00 phases run on Grok Bot. */
  function applyBriefingRunner(runner) {
    const grokbot = runner === "grokbot";
    let changed = false;
    for (const band of AGENT_BANDS) {
      for (const item of band.items) {
        if (!item.id || !item.id.startsWith("briefing-")) continue;
        if (!item.cursorModel) item.cursorModel = item.model;
        const next = grokbot ? "Grok Bot" : item.cursorModel;
        if (item.model !== next) {
          item.model = next;
          changed = true;
        }
      }
    }
    if (changed && agentsEl) {
      agentsEl.dataset.ready = "";
      renderAgents();
    }
  }

  function renderAgents() {
    if (!agentsEl || agentsEl.dataset.ready === "1") return;
    agentsEl.innerHTML = AGENT_BANDS.map((band) => {
      const row = band.items.map(renderAgentItem).join("");
      return `<div class="dash-agent-band">
        <p class="dash-agent-time">${escapeHtml(band.time)}</p>
        <div class="dash-agent-row">${row}</div>
      </div>`;
    }).join("");
    agentsEl.dataset.ready = "1";
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function renderLogins(entries) {
    if (!loginListEl) return;
    loginListEl.innerHTML = entries.map(renderLoginEntry).join("");
    resetRailScroll(loginListEl);
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function renderFutureAgent(entry, index) {
    const id = `lg-future-${index}`;
    const when =
      entry.status === "running" ? "Running" : entry.when || "";
    const href = String(entry.href || "");
    return `<li
      class="dash-entry dash-action"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(entry.sessionId || String(index))}"
    >
      <a class="dash-future-link" href="${escapeHtml(href)}">
        <div class="dash-entry-in">
          <p class="dash-when">${escapeHtml(when)}</p>
          <p class="dash-action-agent">${escapeHtml(entry.workspaceLabel || "")}</p>
          <p class="dash-action-line">${escapeHtml(entry.prompt || entry.title || "")}</p>
        </div>
      </a>
    </li>`;
  }

  function renderEmptyFuture() {
    return `<li
      class="dash-entry dash-action is-empty"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="lg-future-empty"
    >
      <div class="dash-entry-in">
        <p class="dash-action-line">No scheduled agents</p>
      </div>
    </li>`;
  }

  function renderGradeWatch(entry) {
    const id = `lg-grade-${entry.id || "x"}`;
    const href = String(entry.href || "");
    const title = entry.title || "Grade watch";
    return `<li
      class="dash-entry dash-action"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(entry.id || "")}"
    >
      <a class="dash-future-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">
        <div class="dash-entry-in">
          <p class="dash-when">Watching</p>
          <p class="dash-action-agent">Grade watch</p>
          <p class="dash-action-line">${escapeHtml(title)}</p>
        </div>
      </a>
    </li>`;
  }

  function renderFutureAgents(entries, resetScroll, gradeWatches) {
    const agents = Array.isArray(entries) ? entries : [];
    const watches = (Array.isArray(gradeWatches) ? gradeWatches : [])
      .slice()
      .sort((a, b) => {
        const dt = Date.parse(b?.createdAt) - Date.parse(a?.createdAt);
        if (dt) return dt;
        return String(b?.id || "").localeCompare(String(a?.id || ""));
      });
    shown.future = agents;
    if (!futureEl) return;
    const key = [
      watches.map((entry) => `${entry.id || ""}:${entry.createdAt || ""}`).join("|"),
      agents
        .map((entry) => `${entry.sessionId || ""}:${entry.status || ""}:${entry.runAt || ""}`)
        .join("|"),
    ].join("||");
    if (key === futureKey && futureEl.childElementCount) return;
    futureKey = key;
    const rows = [];
    rows.push(...watches.map(renderGradeWatch));
    rows.push(...agents.map(renderFutureAgent));
    if (!rows.length) rows.push(renderEmptyFuture());
    const scroll = futureEl.scrollLeft;
    futureEl.innerHTML = rows.join("");
    if (resetScroll) futureEl.scrollLeft = 0;
    else futureEl.scrollLeft = scroll;
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function renderActions(entries) {
    shown.actions = Array.isArray(entries) ? entries : [];
    if (!actionsEl) return;
    const rows = entries.length
      ? entries.map(renderActionEntry)
      : [renderEmptyAction()];
    actionsEl.innerHTML = rows.join("");
    resetRailScroll(actionsEl);
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  function renderAppDevice(device, index) {
    const id = `lg-app-${device.slot || index}`;
    const statusClass =
      device.status === "rebuild" ? "dash-when is-rebuild" : "dash-when";
    return `<li
      class="dash-entry dash-action"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="${escapeHtml(id)}"
      data-key="${escapeHtml(device.slot || String(index))}"
    >
      <div class="dash-entry-in">
        <p class="${statusClass}">${escapeHtml(device.statusLabel || "")}</p>
        <p class="dash-action-agent">${escapeHtml(device.label || "")}</p>
        <p class="dash-action-line">${escapeHtml(device.detail || "")}</p>
      </div>
    </li>`;
  }

  function renderAppDevices(devices, resetScroll) {
    const rows = Array.isArray(devices) ? devices : [];
    shown.devices = rows;
    if (!appDevicesEl) return;
    const key = JSON.stringify(rows);
    if (key === devicesKey && appDevicesEl.childElementCount) return;
    devicesKey = key;
    const html = rows.length
      ? rows.map(renderAppDevice).join("")
      : `<li
      class="dash-entry dash-action is-empty"
      data-liquid-glass="rounded"
      data-lg-radius="18"
      data-filter-id="lg-app-empty"
    >
      <div class="dash-entry-in">
        <p class="dash-action-line">No device status yet</p>
      </div>
    </li>`;
    const scroll = appDevicesEl.scrollLeft;
    appDevicesEl.innerHTML = html;
    if (resetScroll) appDevicesEl.scrollLeft = 0;
    else appDevicesEl.scrollLeft = scroll;
    queueMicrotask(() => window.reinitLiquidGlass?.());
  }

  /**
   * Straight to the Mac API with a short-lived token, like /home. Each route checks access there.
   * Going through /api/dashboard/* cost one Vercel function call per request.
   */
  async function fetchJson(path, options) {
    let res;
    try {
      res = await window.YanMacApi.macFetch(path, { timeoutMs: 30_000, ...options });
    } catch (err) {
      // No session or no access: the token mint says so before the Mac is asked.
      if (err?.status === 401 || err?.status === 403) {
        return { res: { ok: false, status: err.status }, data: {} };
      }
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }

  async function fetchAppDevices() {
    const { res, data } = await fetchJson("/api/app-devices");
    if (res.status === 401) {
      show("login");
      return null;
    }
    if (res.status === 403) {
      show("denied");
      return null;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `app-devices failed (${res.status})`);
    }
    return data;
  }

  async function fetchChatLog() {
    const { res, data } = await fetchJson("/api/chat-log");
    if (res.status === 401) {
      show("login");
      return null;
    }
    if (res.status === 403) {
      show("denied");
      return null;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `chat-log failed (${res.status})`);
    }
    return data;
  }

  async function fetchAgentActions() {
    const { res, data } = await fetchJson("/api/agent-actions");
    if (res.status === 401) {
      show("login");
      return null;
    }
    if (res.status === 403) {
      show("denied");
      return null;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `agent-actions failed (${res.status})`);
    }
    return data;
  }

  async function fetchFutureAgents() {
    const { res, data } = await fetchJson("/api/future-agents");
    if (res.status === 401) {
      show("login");
      return null;
    }
    if (res.status === 403) {
      show("denied");
      return null;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `future-agents failed (${res.status})`);
    }
    return data;
  }

  async function fetchLoginLog() {
    const { res, data } = await fetchJson("/api/login-log");
    if (res.status === 401) {
      show("login");
      return null;
    }
    if (res.status === 403) {
      show("denied");
      return null;
    }
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `login-log failed (${res.status})`);
    }
    return data;
  }

  /** One-shot: ensure current session is in the login log (covers pre-fix cookies). */
  async function ensureLoginRecorded() {
    try {
      if (sessionStorage.getItem(LOGIN_FLAG) === "1") return;
      sessionStorage.setItem(LOGIN_FLAG, "1");
      await fetchJson("/api/login-log", {
        method: "POST",
        json: {},
      });
    } catch (_) {
      /* non-fatal — OAuth callback is the primary writer */
      try {
        sessionStorage.removeItem(LOGIN_FLAG);
      } catch (_) {}
    }
  }

  async function loadOnce() {
    try {
      const devicesReady = fetchAppDevices();
      devicesReady.catch(() => {});
      const [chat, logins, actions, future] = await Promise.all([
        fetchChatLog(),
        // The login list should include this login, so it waits for the record.
        ensureLoginRecorded().then(fetchLoginLog),
        fetchAgentActions(),
        fetchFutureAgents(),
      ]);
      if (!chat || !logins || !actions || !future) return;
      renderChats(Array.isArray(chat.entries) ? chat.entries : []);
      renderLogins(Array.isArray(logins.entries) ? logins.entries : []);
      renderActions(Array.isArray(actions.entries) ? actions.entries : []);
      applyBriefingRunner(actions.briefingRunner);
      renderFutureAgents(
        Array.isArray(future.entries) ? future.entries : [],
        true,
        Array.isArray(future.gradeWatches) ? future.gradeWatches : []
      );
      try {
        const devices = await devicesReady;
        if (devices) {
          renderAppDevices(Array.isArray(devices.devices) ? devices.devices : [], true);
        }
      } catch (err) {
        console.error("[dashboard] app devices", err);
      }
    } catch (err) {
      console.error("[dashboard]", err);
    }
  }

  async function boot() {
    show("loading");
    try {
      // Mint the Mac token while the session check runs.
      window.YanMacApi?.getMacToken().catch(() => {});
      // yl-home-link.js already asked. Share its answer.
      const { ok, data } = await window.__ylSession;
      if (!ok || !data.authenticated) {
        show("login");
        return;
      }
      if (data.access === "full") {
        userEmail = String(data.email || "").trim().toLowerCase();
        try {
          renderAgents();
          await loadOnce();
        } finally {
          show("full");
        }
        if (futurePoll) clearInterval(futurePoll);
        futurePoll = setInterval(poll, 30_000);
        document.addEventListener("visibilitychange", poll);
        return;
      }
      show("denied");
    } catch (_) {
      show("login");
    }
  }

  /** Scheduled agents and device status. Nothing is asked for while the tab is hidden. */
  function poll() {
    if (document.visibilityState === "hidden") return;
    fetchFutureAgents()
      .then((data) => {
        if (!data) return;
        renderFutureAgents(
          Array.isArray(data.entries) ? data.entries : [],
          false,
          Array.isArray(data.gradeWatches) ? data.gradeWatches : []
        );
      })
      .catch((err) => console.error("[dashboard] future agents", err));
    fetchAppDevices()
      .then((data) => {
        if (!data) return;
        renderAppDevices(Array.isArray(data.devices) ? data.devices : [], false);
      })
      .catch((err) => console.error("[dashboard] app devices", err));
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
