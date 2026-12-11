import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chooseAssignments,
  classAliases,
  fingerprintOf,
  formatDriftPrompt,
  parseTeachers,
  personByName,
  patchCard,
  pickTeacher,
  selectDrift,
  slugsInDigest,
  teachersForPeriod,
  timelineDrift,
  upsertSchedule,
} from "./brain-person-current.js";

const schedule = {
  trimesters: {
    fall: { start: "2026-09-01", end: "2026-11-25" },
    winter: { start: "2026-12-01", end: "2027-03-05" },
    spring: { start: "2027-03-15", end: "2027-06-05" },
  },
};

const schoolText = [
  "Winter E-H: US History E Bandel, Am Lit F Sundberg Lunstrum, Adv Prog: AI & ML Zhou TMAC-102 (G), Physics H.",
  "Winter A-D: Adv Prog: Topics Sieg, Adv Calc Kruger, Spanish 4 Sanchez.",
].join("\n");

const zhouSyllabus =
  "Teachers: Mo Zhou (D,G) (mzhou@school.example) Academic Discipline Technology";
const amLitSyllabus =
  "Teachers: Dr. Ena Jung (F) (ejung@school.example) David Fierce (E, F) (dfierce@school.example) Kirsten Sundberg Lunstrum (E, F)(kslunstrum@school.example) Course Description novels";
const historySyllabus =
  "Teachers: Caitlin McLane (cmclane@school.example) Jeff Bandel (jbandel@school.example) Alex Langer (alanger@school.example) Grade Level 11";
const calcSyllabus =
  "Teachers: Adam Kruger (Periods B, C, D, H) (akruger@school.example) Course Description calculus";
const chingSyllabus = "Teacher: Noah Ching Email: noching@school.example Course Description yoga";
const seeleySyllabus =
  "Teachers: Lane Seeley (H) lseeley@school.example Maritza Tavarez-Brown (B, C, D, G) mtavarez@school.example Course Description physics";
const sanchezSyllabus =
  "Teachers: Ángela Sánchez Periods D | E | F | G | H (ansanchez@school.example) Course Description spanish";

function person(slug, email) {
  return {
    id: `people/${slug}`,
    kind: "person",
    fields: { emails: [email], relationship: "EPS teacher" },
    body: "",
  };
}

const dateKey = "2026-12-11";

describe("teacher match", () => {
  it("reads Zhou, Lunstrum, Sanchez, Seeley, and a single teacher with no periods", () => {
    const zhou = parseTeachers(zhouSyllabus);
    assert.deepEqual(zhou, [{ name: "Mo Zhou", email: "mzhou@school.example", periods: ["D", "G"] }]);
    const am = parseTeachers(amLitSyllabus);
    assert.equal(teachersForPeriod(am, "F").length, 3);
    const line = "Am Lit F Sundberg Lunstrum";
    assert.equal(pickTeacher(teachersForPeriod(am, "F"), line).email, "kslunstrum@school.example");
    assert.equal(teachersForPeriod(parseTeachers(historySyllabus), "E").length, 0);
    assert.equal(parseTeachers(chingSyllabus)[0].email, "noching@school.example");
    assert.equal(teachersForPeriod(parseTeachers(seeleySyllabus), "H")[0].email, "lseeley@school.example");
    const spanish = parseTeachers(sanchezSyllabus);
    assert.equal(spanish[0].name, "Ángela Sánchez");
    assert.ok(spanish[0].periods.includes("D"));
  });

  it("matches a teacher by full name only when one card fits", () => {
    const cards = [
      { id: "people/adam-kruger", fields: { name: "Adam Kruger", aliases: ["Kruger"] } },
      { id: "people/other", fields: { name: "Adam Smith", aliases: [] } },
    ];
    assert.equal(personByName(cards, "Adam Kruger").id, "people/adam-kruger");
    cards.push({ id: "people/adam-kruger-2", fields: { name: "Adam Kruger", aliases: [] } });
    assert.equal(personByName(cards, "Adam Kruger"), null);
  });

  it("assigns Zhou to Adv Prog and skips fall, no-period history, and an ambiguous leftover", () => {
    const classes = [
      {
        id: "advanced-programming-ai-ml",
        name: "Adv Prog: AI & ML",
        trimester: "winter",
        period: "G",
        canvasLink: "https://canvas.instructure.com/courses/3639112",
      },
      {
        id: "data-science-1",
        name: "Data Science 1",
        trimester: "fall",
        period: "A",
        canvasLink: "https://canvas.instructure.com/courses/1",
      },
      {
        id: "us-history",
        name: "United States History",
        trimester: "year",
        period: { fall: "F", winter: "E", spring: "E" },
        canvasLink: "https://canvas.instructure.com/courses/3639282",
      },
      {
        id: "american-literature",
        name: "American Literature",
        trimester: "year",
        period: { fall: "E", winter: "F", spring: "F" },
        canvasLink: "https://canvas.instructure.com/courses/3639279",
      },
    ];
    const courses = [
      { id: 3639112, name: "Advanced Programming: Artificial Intelligence and Machine Learning (Winter)", syllabus: zhouSyllabus },
      { id: 1, name: "Data Science (Fall)", syllabus: zhouSyllabus },
      { id: 3639282, name: "United States History (Winter)", syllabus: historySyllabus },
      { id: 3639279, name: "American Literature (Winter)", syllabus: amLitSyllabus },
    ];
    const courseMap = {
      3639112: "advanced-programming-ai-ml",
      1: "data-science-1",
      3639282: "us-history",
      3639279: "american-literature",
    };
    const people = [
      person("mo-zhou", "mzhou@school.example"),
      person("kirsten-sundberg-lunstrum", "kslunstrum@school.example"),
      person("jeff-bandel", "jbandel@school.example"),
    ];
    const { rows, skipped } = chooseAssignments({
      classes,
      courses,
      courseMap,
      schedule,
      schoolText,
      people,
      dateKey,
    });
    const slugs = rows.map((row) => row.slug).sort();
    assert.deepEqual(slugs, ["kirsten-sundberg-lunstrum", "mo-zhou"]);
    const zhou = rows.find((row) => row.slug === "mo-zhou");
    assert.equal(zhou.period, "G");
    assert.equal(zhou.room, "TMAC-102");
    assert.equal(zhou.label, "winter 2026-27");
    assert.match(skipped.join("\n"), /us-history: no teacher/);
    assert.doesNotMatch(skipped.join("\n"), /data-science/);
  });
});

describe("card rewrite", () => {
  const assignment = {
    classId: "advanced-programming-ai-ml",
    className: "Adv Prog: AI & ML",
    term: "winter",
    label: "winter 2026-27",
    started: "2026-12-01",
    period: "G",
    room: "TMAC-102",
    aliases: classAliases("advanced-programming-ai-ml", "Adv Prog: AI & ML"),
  };

  const card = [
    "---",
    "relationship: EPS teacher (Technology / Data Science 1; Programming 2)",
    "last_touched: 2026-12-02",
    "---",
    "",
    "# Mo Zhou",
    "",
    "> Fall Data Science teacher.",
    "",
    "## Standing",
    "",
    "She taught Data Science in the fall.",
    "",
    "<!-- timeline -->",
    "## Timeline",
    "",
    "- 2026-12-02 | Wrote Yan's RSI letter. [chat]",
    "",
  ].join("\n");

  it("keeps older classes and adds the winter line", () => {
    const patched = patchCard(card, { relationship: "EPS teacher (Technology / Data Science 1; Programming 2)" }, [assignment]);
    assert.match(patched.relationship, /Adv Prog: AI & ML, winter G/);
    assert.match(patched.relationship, /Data Science 1/);
    assert.match(patched.relationship, /Programming 2/);
    assert.match(patched.body, /Yan's Adv Prog: AI & ML teacher \(winter 2026-27, period G, TMAC-102\)/);
    assert.match(patched.body, /Fall Data Science teacher/);
    assert.match(patched.body, /Current \(winter 2026-27\): Adv Prog: AI & ML, period G, TMAC-102/);
    assert.match(patched.body, /2026-12-01 \| winter 2026-27: Yan's Adv Prog: AI & ML teacher/);
    assert.equal(patchCard(patched.body, { relationship: patched.relationship }, [assignment]), null);
  });

  it("leaves a card that already names the class", () => {
    const current = [
      "# Adam Kruger",
      "",
      "> Yan's Advanced Calculus teacher (winter 2026-27, period C).",
      "",
      "## Standing",
      "",
      "Current (winter 2026-27): Advanced Calculus, period C.",
      "",
      "<!-- timeline -->",
      "## Timeline",
      "",
    ].join("\n");
    const calc = {
      ...assignment,
      className: "Advanced Calculus",
      period: "C",
      room: "",
      aliases: classAliases("advanced-calculus", "Advanced Calculus"),
    };
    assert.equal(
      patchCard(current, { relationship: "EPS teacher (Advanced Calculus, winter C)" }, [calc]),
      null,
    );
  });

  it("writes one schedule bullet", () => {
    const next = upsertSchedule("", assignment);
    assert.match(next, /winter 2026-27: Adv Prog: AI & ML, period G, TMAC-102/);
    assert.equal(upsertSchedule(next, assignment), next);
  });
});

describe("drift", () => {
  it("caps eight cards and skips digest slugs", () => {
    const entries = [];
    for (let i = 0; i < 10; i += 1) {
      entries.push({
        slug: `person-${i}`,
        currentAsOf: `2026-12-${String(i + 1).padStart(2, "0")}`,
        facts: ["2026-12-20 moved to robotics club"],
      });
    }
    const digest = "## Entities that appeared\n- people/person-0 said hello\n## Other\n";
    const picked = selectDrift(entries, slugsInDigest(digest));
    assert.equal(picked.length, 8);
    assert.equal(picked[0].slug, "person-1");
    assert.equal(formatDriftPrompt([]), "");
    assert.match(formatDriftPrompt(picked), /person-1/);
    assert.doesNotMatch(formatDriftPrompt(picked), /person-0/);
  });

  it("ignores canvas lines and facts already in standing", () => {
    const body = [
      "> Still the calc teacher.",
      "",
      "## Standing",
      "",
      "Current (winter 2026-27): Advanced Calculus.",
      "",
      "<!-- timeline -->",
      "## Timeline",
      "",
      "- 2026-12-12 | winter canvas refresh [canvas]",
      "- 2026-12-13 | correction: period letter",
      "- 2026-12-14 | Joined the robotics club after school.",
      "- 2026-12-15 | Still the calc teacher this winter.",
      "",
    ].join("\n");
    const facts = timelineDrift(
      { current_as_of: "2026-12-11", relationship: "calc teacher" },
      body,
    );
    assert.equal(facts.length, 1);
    assert.match(facts[0], /robotics club/);
  });

  it("keeps a stable fingerprint", () => {
    const rows = [
      { classId: "b", term: "winter", email: "b@x", period: "B", room: "", slug: "b" },
      { classId: "a", term: "winter", email: "a@x", period: "A", room: "TMAC-102", slug: "a" },
    ];
    assert.equal(fingerprintOf(rows), fingerprintOf([...rows].reverse()));
  });
});
