/**
 * The agent tree on /dashboard, by what starts each agent. /usage takes the
 * names from here too, see server/usage-jobs.js. `job` is what an agent's runs
 * are logged as. One with no `job` does not run on the Claude plan.
 */
(function (root, factory) {
  const bands = factory();
  if (typeof module === "object" && module.exports) module.exports = bands;
  else root.agentBands = bands;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  return [
    {
      time: "every 5m",
      items: [
        {
          id: "life-state",
          job: "life-state",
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
          job: "home-agent",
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
          job: "canvas-assignment",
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
          job: "location-compose",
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
          job: "location-compose",
          name: "Location compose",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true },
        {
          id: "enrichment",
          job: "location-enrichment",
          name: "Location enrichment",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { gap: true },
        {
          id: "takeaways",
          job: "health-takeaways",
          name: "Health takeaways",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        {
          id: "canvas",
          job: "canvas-nightly",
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
          job: "chat-title-refresh",
          name: "Chat title refresh",
          model: "Haiku 5.5 medium",
          kind: "clock",
        },
        {
          id: "life-state-cleanup",
          job: "life-state-cleanup",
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
          job: "triage",
          name: "Nightly triage",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true },
        {
          id: "entities",
          job: "entities",
          name: "Nightly entities",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { edge: true },
        {
          id: "synthesis",
          job: "synthesis",
          name: "Nightly synthesis",
          model: "Opus 5.6 high",
          kind: "after",
        },
        { edge: true },
        {
          id: "actions",
          job: "actions",
          name: "Nightly actions",
          model: "Sonnet 5.6 medium",
          kind: "after",
          optional: true,
        },
        { edge: true },
        {
          id: "lint",
          job: "lint",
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
          job: "location-brain",
          name: "Location brain",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true, wait: true },
        {
          id: "health-brain",
          job: "health-brain",
          name: "Health brain",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
        { edge: true, wait: true },
        {
          id: "fact-check",
          job: "fact-check",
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
          job: "ap-study",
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
          job: "daily-briefing-news",
          name: "Daily news",
          model: "Opus 5.6 high",
          kind: "clock",
        },
        { edge: true },
        {
          id: "briefing-recap",
          job: "daily-briefing-agent-recap",
          name: "Agent recap",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
        { edge: true },
        {
          id: "briefing-unslop",
          job: "daily-briefing-unslop",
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
          job: "calendar-on-demand",
          name: "Calendar or todo",
          model: "Sonnet 5.6 medium",
          kind: "after",
        },
      ],
    },
    {
      time: "fitness",
      items: [
        {
          id: "fitness",
          job: "fitness-agent",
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
          job: "brain-extract",
          name: "Brain extraction",
          model: "Sonnet 5.6 medium",
          kind: "clock",
        },
      ],
    },
  ];
});
