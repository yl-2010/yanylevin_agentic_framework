import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findMatchingDate,
  findMatchingTodo,
  formatDeletedBlock,
  formatHomeActionIndex,
  isSameHomeDate,
  isSameHomeTodo,
  loadHomeActionIndex,
  namesAreSimilar,
  normalizeHomeName,
  sharesSignificantToken,
} from "./home-match.js";

describe("normalizeHomeName", () => {
  it("treats advisor/advisory and year suffixes as the same event name", () => {
    assert.equal(normalizeHomeName("Advisory conference"), "advisor conference");
    assert.equal(
      normalizeHomeName("Advisor conferences 2026–27"),
      "advisor conference"
    );
    assert.equal(
      normalizeHomeName("Advisor conferences 2026-27"),
      "advisor conference"
    );
  });
});

describe("namesAreSimilar", () => {
  it("matches the nightly duplicate pair", () => {
    assert.equal(
      namesAreSimilar("Advisory conference", "Advisor conferences 2026–27"),
      true
    );
  });

  it("matches a longer first-day title against the short one", () => {
    assert.equal(
      namesAreSimilar("First day of school (9th grade)", "First day of school"),
      true
    );
  });

  it("does not match orientation day 1 vs day 2", () => {
    assert.equal(
      namesAreSimilar("Fall Orientation Day 1", "Fall Orientation Day 2"),
      false
    );
  });

  it("does not match unrelated same-day events", () => {
    assert.equal(namesAreSimilar("Homecoming", "Fall colors hike"), false);
  });
});

describe("isSameHomeDate", () => {
  const orig = {
    parent: "user-level",
    name: "Advisory conference",
    date: "2026-08-27",
    time: "14:00",
  };

  it("matches the duplicate on the same parent and day", () => {
    assert.equal(
      isSameHomeDate(orig, {
        parent: "user-level",
        name: "Advisor conferences 2026–27",
        date: "2026-08-27",
        time: "14:00",
      }),
      true
    );
  });

  it("does not match last year's first day", () => {
    assert.equal(
      isSameHomeDate(
        {
          parent: "user-level",
          name: "First day of school (9th grade)",
          date: "2026-09-02",
        },
        {
          parent: "user-level",
          name: "First day of school",
          date: "2025-09-03",
        }
      ),
      false
    );
  });

  it("does not match a different parent", () => {
    assert.equal(
      isSameHomeDate(orig, {
        parent: "class:advisory",
        name: "Advisor conferences 2026–27",
        date: "2026-08-27",
      }),
      false
    );
  });

  it("matches same slot when names share a significant token", () => {
    assert.equal(
      sharesSignificantToken("Yan advisor slot", "Advisory conference"),
      true
    );
    assert.equal(
      isSameHomeDate(orig, {
        parent: "user-level",
        name: "Yan advisor slot",
        date: "2026-08-27",
        time: "14:00",
      }),
      true
    );
  });

  it("does not match the same clock time for unrelated names", () => {
    assert.equal(
      isSameHomeDate(orig, {
        parent: "user-level",
        name: "Dentist",
        date: "2026-08-27",
        time: "14:00",
      }),
      false
    );
  });

  it("findMatchingDate returns the original row", () => {
    const hit = findMatchingDate(
      {
        parent: "user-level",
        name: "Advisor conferences 2026–27",
        date: "2026-08-27",
      },
      [orig]
    );
    assert.equal(hit, orig);
  });
});

describe("isSameHomeTodo", () => {
  const essay = {
    parent: "class:lit",
    name: "Essay",
    dueDate: "2026-09-12",
    dueTime: "23:59",
  };

  it("matches a similar title on the same due date", () => {
    assert.equal(
      isSameHomeTodo(essay, {
        parent: "class:lit",
        name: "Essay (draft)",
        dueDate: "2026-09-12",
      }),
      false
    );
    assert.equal(
      isSameHomeTodo(essay, {
        parent: "class:lit",
        name: "Lit essay",
        dueDate: "2026-09-12",
      }),
      false
    );
    assert.equal(
      isSameHomeTodo(essay, {
        parent: "class:lit",
        name: "Essay",
        dueDate: "2026-09-12",
      }),
      true
    );
  });

  it("treats missing dueDate as the same undated todo", () => {
    assert.equal(
      isSameHomeTodo(
        { parent: "user-level", name: "Call Robotics", dueDate: "" },
        { parent: "user-level", name: "Call Robotics" }
      ),
      true
    );
  });

  it("findMatchingTodo returns the row", () => {
    assert.equal(
      findMatchingTodo({ parent: "class:lit", name: "Essay", dueDate: "2026-09-12" }, [
        essay,
      ]),
      essay
    );
  });
});

describe("loadHomeActionIndex", () => {
  it("lists dates and open todos, skipping fixtures and done todos", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-match-"));
    try {
      await mkdir(join(root, "dates", "advisory-conference"), { recursive: true });
      await writeFile(
        join(root, "dates", "advisory-conference", "date.json"),
        JSON.stringify({
          name: "Advisory conference",
          date: "2026-08-27",
          time: "14:00",
        })
      );
      await mkdir(join(root, "dates", "_example-college-night"), { recursive: true });
      await writeFile(
        join(root, "dates", "_example-college-night", "date.json"),
        JSON.stringify({
          name: "College night",
          date: "2026-10-01",
          fixture: true,
        })
      );
      await mkdir(join(root, "todos", "open-call"), { recursive: true });
      await writeFile(
        join(root, "todos", "open-call", "todo.json"),
        JSON.stringify({ name: "Call Robotics", dueDate: "2026-08-28", done: false })
      );
      await mkdir(join(root, "todos", "done-one"), { recursive: true });
      await writeFile(
        join(root, "todos", "done-one", "todo.json"),
        JSON.stringify({ name: "Done already", dueDate: "2026-08-01", done: true })
      );
      await mkdir(join(root, "classes", "lit", "dates", "quiz"), { recursive: true });
      await writeFile(
        join(root, "classes", "lit", "class.json"),
        JSON.stringify({ name: "Lit", period: "F", trimester: "year" })
      );
      await writeFile(
        join(root, "classes", "lit", "dates", "quiz", "date.json"),
        JSON.stringify({ name: "Quiz", date: "2026-09-10" })
      );
      await mkdir(join(root, "projects", "robotics", "dates", "webinar"), {
        recursive: true,
      });
      await writeFile(
        join(root, "projects", "robotics", "project.json"),
        JSON.stringify({ name: "Robotics" })
      );
      await writeFile(
        join(root, "projects", "robotics", "dates", "webinar", "date.json"),
        JSON.stringify({
          name: "Robotics webinar",
          date: "2026-08-23",
          time: "16:00",
        })
      );

      const index = await loadHomeActionIndex(root);
      assert.equal(index.dates.length, 3);
      assert.equal(index.todos.length, 1);
      assert.match(index.text, /Advisory conference/);
      assert.match(index.text, /user-level dates\/advisory-conference/);
      assert.match(index.text, /class:lit classes\/lit\/dates\/quiz/);
      assert.match(index.text, /project:robotics/);
      assert.match(index.text, /Call Robotics/);
      assert.doesNotMatch(index.text, /College night/);
      assert.doesNotMatch(index.text, /Done already/);
      assert.doesNotMatch(index.text, /Manually deleted objects/);
      assert.equal(
        findMatchingDate(
          {
            parent: "user-level",
            name: "Advisor conferences 2026–27",
            date: "2026-08-27",
          },
          index.dates
        )?.path,
        "dates/advisory-conference"
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists project items, and gives the folder that is really on disk", async () => {
    const base = await mkdtemp(join(tmpdir(), "home-match-projects-"));
    const root = join(base, "home");
    const project = join(base, "Example Project");
    const put = async (dir, file, props) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, file), JSON.stringify(props));
    };
    try {
      await put(join(root, "todos", ".hidden-form"), "todo.json", { name: "Hidden form", dueDate: "2026-12-30" });
      await put(join(project, "todos", "essay-draft"), "todo.json", { name: "Essay draft", dueDate: "2026-12-31" });
      await put(join(project, "dates", "tournament"), "date.json", { name: "Tournament", date: "2027-02-06" });
      const index = await loadHomeActionIndex(root, {
        since: "2026-12-08",
        projects: [{ id: "example-project", dir: project }],
      });
      const lines = index.text.split("\n");
      assert.ok(lines.includes('- 2026-12-30 -- "Hidden form" user-level todos/.hidden-form'));
      assert.ok(
        lines.includes(
          `- 2026-12-31 -- "Essay draft" project:example-project ${join(project, "todos", "essay-draft")}`
        )
      );
      assert.ok(
        lines.includes(
          `- 2027-02-06 -- "Tournament" project:example-project ${join(project, "dates", "tournament")}`
        )
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("formatHomeActionIndex says None when empty", () => {
    const text = formatHomeActionIndex([], []);
    assert.match(text, /never a new slug/);
    assert.match(text, /None/);
  });

  it("with since, lists what is current and keeps old work out of the text", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-match-since-"));
    const put = async (dir, file, props) => {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, file), JSON.stringify(props));
    };
    try {
      await put("dates/old-trip", "date.json", { name: "Old trip", date: "2025-03-01" });
      await put("dates/new-trip", "date.json", { name: "New trip", date: "2026-12-30" });
      await put("todos/late-form", "todo.json", { name: "Late form", dueDate: "2026-10-01" });
      await put("todos/2026-12-21-daily-briefing", "todo.json", { name: "Briefing", dueDate: "2026-12-21" });
      const index = await loadHomeActionIndex(root, { since: "2026-12-08" });
      assert.equal(index.dates.length, 2);
      assert.match(index.text, /New trip/);
      assert.match(index.text, /Late form/);
      assert.doesNotMatch(index.text, /Old trip|Briefing/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("appends deleted.md with a judgement skip instruction", async () => {
    const root = await mkdtemp(join(tmpdir(), "home-match-del-"));
    try {
      await mkdir(join(root, "dates", "picnic"), { recursive: true });
      await writeFile(
        join(root, "dates", "picnic", "date.json"),
        JSON.stringify({ name: "School picnic", date: "2026-09-12" })
      );
      await writeFile(
        join(root, "deleted.md"),
        [
          "# Manually deleted",
          "",
          "## Items",
          "",
          "- deleted 2026-08-25 15:04 | date | First day of school (9th grade) | on 2026-09-02 08:15 | user-level | was dates/first-day-school-2026-27",
          "",
        ].join("\n")
      );

      const index = await loadHomeActionIndex(root);
      assert.match(index.text, /School picnic/);
      assert.match(index.text, /Manually deleted objects \(deleted\.md\)/);
      assert.match(index.text, /Judgement, not exact date\/time/);
      assert.match(index.text, /First day of school \(9th grade\)/);
      assert.match(index.text, /2026-09-02 08:15/);
      assert.equal(index.deletedMarkdown.includes("first-day-school-2026-27"), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves out calendar rows a job cannot use, and keeps every date and todo row", () => {
    const text = [
      "# Manually deleted",
      "Intro for people.",
      "- deleted 2026-09-02 12:11 | calendar | Old lunch | on 2026-09-03 12:00 | iCloud Personal | was OLD",
      "- deleted 2026-12-01 12:11 | calendar | New lunch | on 2026-12-30 12:00 | iCloud Personal | was NEW",
      "- deleted 2026-09-02 12:11 | todo | Old essay | on 2026-09-03 08:30 | class:lit | was todos/old-essay",
      "- deleted 2026-09-02 12:11 | date | Old trip | on 2026-09-03 | user-level | was dates/old-trip",
    ].join("\n");
    const now = new Date("2026-12-22T19:00:00Z");
    const all = formatDeletedBlock(text, { now });
    assert.match(all, /New lunch/);
    assert.match(all, /Old essay/);
    assert.match(all, /Old trip/);
    assert.match(all, /skip only an identical one/);
    assert.doesNotMatch(all, /Old lunch|Intro for people/);
    const canvas = formatDeletedBlock(text, { calendar: false, now });
    assert.match(canvas, /Old essay/);
    assert.match(canvas, /Old trip/);
    assert.doesNotMatch(canvas, /lunch|Apple Calendar/);
  });

  it("formatDeletedBlock is empty when there is no list", () => {
    assert.equal(formatDeletedBlock(""), "");
    assert.equal(formatDeletedBlock("   "), "");
  });
});
