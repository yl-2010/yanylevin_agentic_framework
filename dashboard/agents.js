/**
 * The agent tree on /dashboard, by what starts each agent. /usage takes the
 * names from here too, see server/usage-jobs.js. `job` is what an agent's runs
 * are logged as. One with no `job` does not run on the Claude plan.
 *
 * An agent with `parts` is one agent made of several runs. The tree shows its
 * parts after a click, and /usage counts them all under its name.
 *
 * `time` names a clock in `clocks` or says what the trigger is. The clocks here
 * are the defaults. The dashboard gets the real ones from the Mac.
 */
(function (root, factory) {
  const tree = factory();
  if (typeof module === "object" && module.exports) module.exports = tree;
  else root.agentTree = tree;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const HAIKU = "Haiku 5.5 medium";
  const SONNET = "Sonnet 5.6 medium";
  const OPUS = "Opus 5.6 high";
  const THEN = { edge: true };
  const WAIT = { edge: true, wait: true };

  const clocks = {
    nightly: "01:00",
    titles: "01:30",
    cleanup: "01:30",
    synthesis: "02:30",
    brain: "03:00",
    urgentFix: "03:15",
    apStudy: "04:00",
    briefing: "04:30",
  };

  const start = (id, name, model, job, more) => ({ id, name, model, job, kind: "clock", ...more });
  const after = (id, name, model, job, more) => ({ id, name, model, job, kind: "after", ...more });
  const parent = (id, name, parts) => ({ id, name, kind: "clock", parts });
  const skips = { optional: true };

  const bands = [
    {
      time: ["every 5m", "cleanup"],
      items: [
        parent("life", "Life state", [
          { time: ["every 5m"], items: [start("life-state", "Life state check", "gpt-oss 20b", "life-state")] },
          { time: ["cleanup"], items: [start("life-state-cleanup", "Life-state cleanup", HAIKU, "life-state-cleanup")] },
        ]),
      ],
    },
    {
      time: ["hourly"],
      items: [
        parent("home", "Home agent", [
          {
            time: ["hourly"],
            items: [
              start("home-agent", "Home check", SONNET, "home-agent", skips),
              WAIT,
              after("home-agent-confirm", "Vacuum confirm", SONNET, "home-agent-confirm", skips),
            ],
          },
        ]),
      ],
    },
    {
      time: ["every 4h", "nightly"],
      items: [
        parent("location", "Location history", [
          { time: ["every 4h"], items: [start("compose-4h", "Location compose", SONNET, "location-compose", skips)] },
          {
            time: ["nightly"],
            items: [
              start("compose-0100", "Location compose", SONNET, "location-compose", skips),
              THEN,
              after("enrichment", "Location enrichment", SONNET, "location-enrichment"),
            ],
          },
        ]),
        start("takeaways", "Health takeaways", SONNET, "health-takeaways", skips),
      ],
    },
    {
      time: ["new assignment", "nightly"],
      items: [
        parent("canvas", "Canvas sync", [
          { time: ["new assignment"], items: [start("canvas-assignment", "Canvas assignment", SONNET, "canvas-assignment")] },
          { time: ["nightly"], items: [start("canvas-nightly", "Canvas LMS sync", SONNET, "canvas-nightly")] },
        ]),
      ],
    },
    {
      time: ["new chat", "titles"],
      items: [
        parent("titles", "Chat titles", [
          { time: ["new chat"], items: [start("chat-title", "Chat title", HAIKU, "chat-title")] },
          { time: ["titles"], items: [start("chat-title-refresh", "Chat title refresh", HAIKU, "chat-title-refresh")] },
        ]),
      ],
    },
    {
      time: ["synthesis", "brain"],
      items: [
        parent("nightly-brain", "Nightly brain", [
          {
            time: ["synthesis"],
            items: [
              start("triage", "Nightly triage", SONNET, "triage"),
              THEN,
              after("entities", "Nightly entities", SONNET, "entities"),
              THEN,
              after("synthesis", "Nightly synthesis", OPUS, "synthesis"),
              THEN,
              after("actions", "Nightly actions", SONNET, "actions", skips),
              THEN,
              after("lint", "Nightly lint", HAIKU, "lint"),
            ],
          },
          {
            time: ["brain"],
            items: [
              start("location-brain", "Location brain", SONNET, "location-brain"),
              WAIT,
              after("health-brain", "Health brain", SONNET, "health-brain"),
              WAIT,
              after("fact-check", "Nightly fact-check", SONNET, "fact-check"),
            ],
          },
        ]),
      ],
    },
    {
      time: ["urgentFix", "briefing"],
      items: [
        parent("daily-briefing", "Daily briefing", [
          { time: ["urgentFix"], items: [start("urgent-fix", "Urgent fix", OPUS, "urgent-fix")] },
          {
            time: ["briefing"],
            items: [
              start("briefing-news", "Daily news", OPUS, "daily-briefing-news"),
              THEN,
              after("briefing-recap", "Agent recap", SONNET, "daily-briefing-agent-recap"),
              THEN,
              after("briefing-unslop", "Unslop", HAIKU, "daily-briefing-unslop"),
            ],
          },
        ]),
      ],
    },
    {
      time: ["apStudy"],
      items: [start("ap-study", "AP study", OPUS, "ap-study")],
    },
    {
      time: ["message or email"],
      items: [
        parent("calendar", "Calendar or todo", [
          {
            time: ["message or email"],
            items: [
              start("jev-calendar", "Jev", "yes or no"),
              THEN,
              after("calendar-on-demand", "Add event or todo", SONNET, "calendar-on-demand", skips),
            ],
          },
        ]),
      ],
    },
    {
      time: ["chat"],
      items: [
        start("personal-chat", "Personal chat", "picked per chat", "personal-chat"),
      ],
    },
    {
      time: ["@agent"],
      items: [
        start("imessage-agent", "iMessage agent", "picked per mention", "imessage-agent"),
        start("tiktok-agent", "TikTok agent", "picked per mention", "tiktok-agent"),
        start("instagram-agent", "Instagram agent", "picked per mention", "instagram-agent"),
      ],
    },
    {
      time: ["after a reply"],
      items: [start("brain-extraction", "Brain extraction", SONNET, "brain-extract")],
    },
    {
      time: ["its set time"],
      items: [start("future-agent", "Future agent", "picked per task", "future-agent")],
    },
    {
      time: ["fitness"],
      items: [start("fitness", "Fitness", HAIKU, "fitness-agent")],
    },
    {
      time: ["public question"],
      items: [start("public-faq", "Site FAQ", "gpt-oss 20b")],
    },
  ];

  const agentsOf = (list) => list.flatMap((band) => band.items).filter((item) => item.name);
  /** Every agent, with the runs that are its own: [{ name, runs: [{ name, job, model }] }]. */
  const agents = agentsOf(bands).map((item) => ({
    ...item,
    runs: item.parts ? agentsOf(item.parts) : [item],
  }));
  /** A band's label, with the clocks the Mac reports. */
  const timeText = (time, now) => time.map((name) => now?.[name] || clocks[name] || name).join(", ");

  return { clocks, bands, agents, timeText };
});
