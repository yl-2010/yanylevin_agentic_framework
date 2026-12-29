import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUsageReport, withTenths } from "./claude-limits.js";

const line = (limits, text = "Current session: 10% used") =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] }, usage_report: { rate_limits: { limits } } });

test("takes every limit Claude reports, whatever they are", () => {
  const { limits, note } = parseUsageReport(
    [
      '{"type":"system"}',
      line([
        { kind: "session", group: "session", percent: 10, resets_at: "2030-01-01T05:00:00Z", scope: null },
        { kind: "weekly_scoped", group: "weekly", percent: 3, resets_at: "2030-01-05T00:00:00Z", scope: { model: { display_name: "Fable" } } },
      ]),
    ].join("\n")
  );
  assert.deepEqual(limits, [
    { kind: "session", group: "session", scope: "", percent: 10, resetsAt: "2030-01-01T05:00:00.000Z" },
    { kind: "weekly_scoped", group: "weekly", scope: "Fable", percent: 3, resetsAt: "2030-01-05T00:00:00.000Z" },
  ]);
  assert.equal(note, "");
});

test("a window that has not started has no reset time", () => {
  assert.equal(parseUsageReport(line([{ kind: "session", group: "session", percent: 0, resets_at: null }])).limits[0].resetsAt, "");
});

test("a limit with no number is dropped, not shown as zero", () => {
  assert.deepEqual(parseUsageReport(line([{ kind: "session", group: "session" }, null])).limits, []);
});

test("keeps Claude Code's own warning that the numbers are old", () => {
  assert.match(parseUsageReport(line([], "Showing last-known usage from 2 hours ago")).note, /last-known usage/);
});

test("an answer with no limits is an error, not an empty plan", () => {
  assert.throws(() => parseUsageReport('{"type":"result"}'), /no plan limits/);
  assert.throws(() => parseUsageReport(""), /no plan limits/);
});

test("takes the tenth Claude Code kept for the same limit", () => {
  const limits = [
    { kind: "weekly_all", scope: "", percent: 96 },
    { kind: "weekly_scoped", scope: "Fable", percent: 7 },
  ];
  const cached = [
    { kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent_precise: 6.5 },
    { kind: "weekly_all", scope: null, percent_precise: 95.8 },
  ];
  assert.deepEqual(withTenths(limits, cached), [
    { kind: "weekly_all", scope: "", percent: 95.8, tenths: true },
    { kind: "weekly_scoped", scope: "Fable", percent: 6.5, tenths: true },
  ]);
});

test("the whole number stands with no tenth, or one from another reading", () => {
  const limits = [{ kind: "weekly_all", scope: "", percent: 96 }];
  for (const cached of [undefined, [], [null], [{ kind: "weekly_all", percent: 96 }], [{ kind: "weekly_all", percent_precise: 2.1 }]]) {
    assert.deepEqual(withTenths(limits, cached), limits);
  }
});
