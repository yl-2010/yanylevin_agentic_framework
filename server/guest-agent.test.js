import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRIEND_HOURLY_LIMIT,
  GUEST_COMPOSER_SPEC,
  GUEST_FRIEND_COMPOSER_SPEC,
  GUEST_GROK_SPEC,
  ADI_AGENTG_HOURLY,
  AGENTG_DAILY_LIMIT,
  agentgHourlyLimitFor,
  formatAgentgDailyLimitMessage,
  jypeMentionModelSpec,
  HOURLY_LIMIT,
  NIKHIL_IMESSAGE_BOOST_FROM_MS,
  NIKHIL_IMESSAGE_BOOST_UNTIL_MS,
  exampleImessageBoostActive,
  contactHasHandle,
  dayKey,
  displayGivenName,
  evaluateGuestMention,
  formatGuestUserBubble,
  formatRateLimitMessage,
  formatRetryAt,
  guestRunModels,
  hourKey,
  isFriendGuest,
  isUncappedGuest,
  isUnlimitedComposerGuest,
  knownGuestSlug,
  hourlyLimitForSlug,
  personLabelForHandle,
  phonesMatch,
  platformLabel,
  quotaKeyFor,
  resetGuestAgentCaches,
  resolvePerson,
  describeGuestAudience,
  takeGuestSlot,
  isTeamsClassOf2028Chat,
  isAllowedTeamsClassOf2028Caller,
  withoutFast,
} from "./guest-agent.js";

const PRASHAM = {
  id: "people/alex-rivera",
  kind: "person",
  name: "Alex Rivera",
  fields: {
    aliases: ["Alex"],
    emails: ["friend@school.example"],
    phones: ["+15555550111"],
  },
};

const JEFFERY = {
  id: "people/example-friend",
  kind: "person",
  name: "Example Friend",
  fields: {
    aliases: ["Example Friend"],
    emails: [],
    phones: ["+15555550122"],
  },
};

const EVERETTE = {
  id: "people/example-neighbor",
  kind: "person",
  name: "Example Neighbor",
  fields: {
    aliases: ["Example Neighbor"],
    emails: ["edeng@school.example"],
    phones: ["+15555550133"],
  },
};

const LEV = {
  id: "people/lev-kosinsky",
  kind: "person",
  name: "Lev Kosinsky",
  fields: {
    aliases: ["Lev"],
    emails: ["lkosinsky@school.example"],
    phones: ["+15555550888"],
  },
};

const PEOPLE = [PRASHAM, JEFFERY, EVERETTE, LEV];

const FIVE_PM = new Date("2026-09-10T17:12:00-07:00");
const SIX_PM = new Date("2026-09-10T18:00:00-07:00");

function contact(first, phones, emails = "") {
  return {
    first,
    last: "Test",
    name: `${first} Test`,
    phones,
    emails,
  };
}

describe("guest-agent helpers", () => {
  it("matches phones on last 10 digits", () => {
    assert.equal(phonesMatch("+15555550111", "555-555-0111"), true);
    assert.equal(phonesMatch("+15555550111", "+15555550999"), false);
  });

  it("matches a contact by phone or email", () => {
    const row = contact("Sam", "+1 555-555-0111", "sam@icloud.com");
    assert.equal(contactHasHandle(row, "+15555550111"), true);
    assert.equal(contactHasHandle(row, "sam@icloud.com"), true);
    assert.equal(contactHasHandle(row, "+15555550999"), false);
  });

  it("resolves a person from phone, email, or full name", () => {
    assert.equal(
      personSlugOf(resolvePerson(PEOPLE, { handle: "+15555550111" })),
      "alex-rivera"
    );
    assert.equal(
      personSlugOf(resolvePerson(PEOPLE, { email: "friend@school.example" })),
      "alex-rivera"
    );
    assert.equal(
      personSlugOf(resolvePerson(PEOPLE, { name: "Example Friend" })),
      "example-friend"
    );
    assert.equal(resolvePerson(PEOPLE, { name: "Nobody" }), null);
  });

  it("names a phone DM from the person card", () => {
    assert.equal(personLabelForHandle(PEOPLE, "+15555550111"), "Alex");
    assert.equal(personLabelForHandle(PEOPLE, "555-555-0111"), "Alex");
    assert.equal(
      personLabelForHandle(
        [
          {
            id: "people/some-oracle-contact",
            name: "Some Oracle",
            fields: { aliases: ["Some Oracle"], phones: ["+14256586756"] },
          },
        ],
        "+14256586756"
      ),
      "Some Oracle"
    );
    assert.equal(
      personLabelForHandle(
        [{ name: "Rajasi Saha", fields: { phones: ["+14252695798"] } }],
        "+14252695798"
      ),
      "Rajasi"
    );
    assert.equal(
      personLabelForHandle(
        [
          PRASHAM,
          {
            id: "people/other",
            name: "Other Person",
            fields: { aliases: ["Other"], phones: ["+15555550111"] },
          },
        ],
        "+15555550111"
      ),
      ""
    );
    assert.equal(personLabelForHandle(PEOPLE, "Nikita"), "");
  });

  it("uses the given name for the From line", () => {
    assert.equal(
      displayGivenName({ person: PRASHAM, contact: null, fromName: "" }),
      "Alex"
    );
    assert.equal(
      formatGuestUserBubble({
        name: "Alex",
        platform: "iMessage",
        text: "@agent is yan free this afternoon",
      }),
      "From Alex on iMessage:\n\n@agent is yan free this afternoon"
    );
    assert.equal(platformLabel("teams"), "Teams");
    assert.equal(platformLabel("imessage"), "iMessage");
  });

  it("uses Pacific clock hours, not a rolling 60 minutes", () => {
    assert.equal(hourKey(FIVE_PM), "2026-09-10T17");
    assert.equal(hourKey(new Date("2026-09-10T17:59:00-07:00")), "2026-09-10T17");
    assert.equal(hourKey(SIX_PM), "2026-09-10T18");
    assert.equal(dayKey(FIVE_PM), "2026-09-10");
    assert.equal(formatRetryAt(FIVE_PM), "6:00 PM");
    assert.equal(formatRetryAt(new Date("2026-09-10T23:10:00-07:00")), "12:00 AM");
    assert.match(
      formatRateLimitMessage("6:00 PM"),
      /Try again at 6:00 PM\.$/
    );
  });

  it("keys quota by slug when known", () => {
    assert.equal(quotaKeyFor("+15555550111", "alex-rivera"), "alex-rivera");
    assert.equal(quotaKeyFor("+15555550999", ""), "phone:5555550999");
  });

  it("labels 1:1 vs group audience", () => {
    assert.deepEqual(
      describeGuestAudience("imessage", {
        chat: "Sam",
        chatId: "+15555550999",
        handle: "+15555550999",
      }),
      { kind: "dm", threadLabel: "Sam", viewers: [] }
    );
    assert.equal(
      describeGuestAudience("imessage", {
        chat: "JYPE",
        chatId: "chat123",
        handle: "+15555550111",
      }).kind,
      "group"
    );
    const teamsGroup = describeGuestAudience("teams", {
      chat: "Class of 2028",
      chatType: "group",
      members: [
        { name: "Alex Rivera" },
        { name: "Yan Levin" },
        { name: "Sam Classmate" },
      ],
    });
    assert.equal(teamsGroup.kind, "group");
    assert.equal(teamsGroup.threadLabel, "Class of 2028");
    assert.equal(teamsGroup.gradeWide, true);
    assert.deepEqual(teamsGroup.viewers, ["Alex Rivera", "Sam Classmate"]);
    assert.equal(
      describeGuestAudience("teams", {
        chat: "Alex",
        chatType: "oneOnOne",
        members: [{ name: "Alex Rivera" }],
      }).kind,
      "dm"
    );
    assert.equal(
      isTeamsClassOf2028Chat({ chat: "Class of 2028", chatType: "group" }),
      true
    );
    assert.equal(
      isTeamsClassOf2028Chat({ chat: "EPS Class of 2028", chatType: "group" }),
      true
    );
    assert.equal(
      isTeamsClassOf2028Chat({ chat: "Class of 2028", chatType: "oneOnOne" }),
      false
    );
    assert.equal(
      isTeamsClassOf2028Chat({ chat: "JYPE", chatType: "group" }),
      false
    );
    assert.equal(isAllowedTeamsClassOf2028Caller("alex-rivera", ""), true);
    assert.equal(isAllowedTeamsClassOf2028Caller("example-friend", ""), true);
    assert.equal(isAllowedTeamsClassOf2028Caller("example-neighbor", ""), true);
    assert.equal(isAllowedTeamsClassOf2028Caller("", "Example Friend"), true);
    assert.equal(isAllowedTeamsClassOf2028Caller("", "Sam Classmate"), false);
  });
});

function personSlugOf(entity) {
  return entity ? String(entity.id).replace(/^people\//, "") : "";
}

describe("guest-agent limits", () => {
  beforeEach(() => {
    resetGuestAgentCaches();
  });

  it("caps at 10 per clock hour and resets at the next hour", async () => {
    assert.equal(HOURLY_LIMIT, 10);
    const dir = await mkdtemp(join(tmpdir(), "guest-limit-"));
    const statePath = join(dir, "limits.json");
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      const slot = await takeGuestSlot({
        platform: "imessage",
        personKey: "sam",
        now: FIVE_PM,
        statePath,
      });
      assert.equal(slot.overHourly, false);
    }
    const blocked = await takeGuestSlot({
      platform: "imessage",
      personKey: "sam",
      now: FIVE_PM,
      statePath,
    });
    assert.equal(blocked.overHourly, true);
    const nextHour = await takeGuestSlot({
      platform: "imessage",
      personKey: "sam",
      now: SIX_PM,
      statePath,
    });
    assert.equal(nextHour.overHourly, false);
    assert.equal(nextHour.hourCount, 1);
  });

  it("keeps iMessage and Teams counters separate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-limit-"));
    const statePath = join(dir, "limits.json");
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      await takeGuestSlot({
        platform: "imessage",
        personKey: "alex-rivera",
        slug: "alex-rivera",
        now: FIVE_PM,
        statePath,
      });
    }
    const teams = await takeGuestSlot({
      platform: "teams",
      personKey: "alex-rivera",
      slug: "alex-rivera",
      now: FIVE_PM,
      statePath,
    });
    assert.equal(teams.overHourly, false);
    assert.equal(teams.useGrok, false);
  });

  it("does not cap Alex on the hour, on Grok, or on @agentg", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-limit-"));
    const statePath = join(dir, "limits.json");
    assert.equal(isUncappedGuest("alex-rivera"), true);
    assert.equal(isUncappedGuest("id:prasham dhruva"), true);
    assert.equal(hourlyLimitForSlug("alex-rivera"), Infinity);
    assert.equal(knownGuestSlug({ name: "Alex Rivera" }), "alex-rivera");
    assert.equal(
      knownGuestSlug({ email: "friend@school.example" }),
      "alex-rivera"
    );
    for (let i = 0; i < FRIEND_HOURLY_LIMIT + 5; i += 1) {
      const slot = await takeGuestSlot({
        platform: "teams",
        personKey: "alex-rivera",
        slug: "alex-rivera",
        now: FIVE_PM,
        statePath,
      });
      assert.equal(slot.overHourly, false);
      assert.equal(slot.useGrok, false);
    }
    for (let i = 0; i < AGENTG_DAILY_LIMIT + 2; i += 1) {
      const slot = await takeGuestSlot({
        platform: "imessage",
        personKey: "alex-rivera",
        slug: "alex-rivera",
        now: FIVE_PM,
        statePath,
        agentg: true,
      });
      assert.equal(slot.overHourly, false);
      assert.equal(slot.overDaily, false);
      assert.equal(slot.useGrok, true);
    }
  });

  it("gives Example Friend and Example Neighbor unlimited Composer on @agent and does not spend a Grok turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-limit-"));
    const statePath = join(dir, "limits.json");
    assert.equal(isUnlimitedComposerGuest("example-friend"), true);
    assert.equal(isUnlimitedComposerGuest("example-neighbor"), true);
    assert.equal(isUnlimitedComposerGuest("id:jeffery xu"), true);
    assert.equal(isUnlimitedComposerGuest("id:everette deng"), true);
    for (const slug of ["example-friend", "example-neighbor"]) {
      for (let i = 0; i < FRIEND_HOURLY_LIMIT + 5; i += 1) {
        const slot = await takeGuestSlot({
          platform: "teams",
          personKey: slug,
          slug,
          now: FIVE_PM,
          statePath,
        });
        assert.equal(slot.overHourly, false);
        assert.equal(slot.useGrok, false);
      }
    }
    const named = await takeGuestSlot({
      platform: "teams",
      personKey: "id:everette deng",
      slug: "",
      now: FIVE_PM,
      statePath,
    });
    assert.equal(named.overHourly, false);
    assert.equal(named.useGrok, false);
    const grok = await takeGuestSlot({
      platform: "imessage",
      personKey: "example-friend",
      slug: "example-friend",
      now: FIVE_PM,
      statePath,
      agentg: true,
    });
    assert.equal(grok.overHourly, false);
    assert.equal(grok.overDaily, false);
    assert.equal(grok.useGrok, true);
  });

  it("keeps Fast off on Grok and Composer for the three friends", () => {
    assert.equal(isFriendGuest("example-friend", ""), true);
    assert.equal(isFriendGuest("", "Example Neighbor"), true);
    assert.equal(isFriendGuest("", "Sam"), false);
    const grok = withoutFast({
      id: "grok-4.7",
      params: [
        { id: "context", value: "256k" },
        { id: "reasoning_effort", value: "high" },
        { id: "fast", value: "true" },
      ],
    });
    assert.equal(grok.params.find((p) => p.id === "fast")?.value, "false");
    assert.equal(grok.params.find((p) => p.id === "reasoning_effort")?.value, "high");
    const run = guestRunModels({
      slug: "alex-rivera",
      displayName: "Alex",
      model: GUEST_GROK_SPEC,
    });
    assert.equal(run.preferred.id, "grok-4.7");
    assert.equal(run.preferred.params.find((p) => p.id === "fast")?.value, "false");
    assert.equal(run.fallback.id, "composer-2.5");
    assert.equal(run.fallback.params.find((p) => p.id === "fast")?.value, "false");
  });
});

describe("evaluateGuestMention", () => {
  beforeEach(() => {
    resetGuestAgentCaches();
  });

  it("ignores iMessage senders who are not in Contacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const decision = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550999",
        text: "@agent hi",
      },
      contacts: [contact("Sam", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath: join(dir, "limits.json"),
    });
    assert.equal(decision.action, "ignore");
  });

  it("starts an iMessage guest turn on Composer for a contact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const decision = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550888",
        chatId: "+15555550888",
        text: "@agent hi",
        chat: "Lev",
      },
      contacts: [contact("Lev", "+15555550888", "lkosinsky@school.example")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath: join(dir, "limits.json"),
    });
    assert.equal(decision.action, "start");
    assert.equal(decision.caller.displayName, "Lev");
    assert.equal(decision.caller.model.id, "composer-2.5");
    assert.equal(decision.caller.model.params[0].value, "false");
    assert.equal(decision.caller.audience.kind, "dm");
  });

  it("uses Composer for Alex's iMessage @agent and prefixes the name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const decision = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550111",
        text: "@agent is yan free this afternoon",
      },
      contacts: [contact("Alex", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath: join(dir, "limits.json"),
    });
    assert.equal(decision.action, "start");
    assert.equal(decision.caller.slug, "alex-rivera");
    assert.equal(decision.caller.model.id, "composer-2.5");
    assert.equal(
      decision.caller.model.params.find((p) => p.id === "fast")?.value,
      "false"
    );
    assert.equal(
      formatGuestUserBubble({
        name: decision.caller.displayName,
        platform: platformLabel(decision.platform),
        text: "@agent is yan free this afternoon",
      }),
      "From Alex on iMessage:\n\n@agent is yan free this afternoon"
    );
  });

  it("keeps Teams @agent on Composer for Alex with no cap, and @agentg on Grok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const base = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "friend@school.example",
        chat: "Alex Rivera",
        chatId: "19:prasham",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < FRIEND_HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.model.id, "composer-2.5");
    }
    const grok = await evaluateGuestMention({
      ...base,
      message: { ...base.message, text: "@agentg hi" },
    });
    assert.equal(grok.action, "start");
    assert.equal(grok.caller.model.id, "grok-4.7");
    assert.equal(grok.caller.forceGrok, true);
  });

  it("does not cap Alex when Teams has his name, no email, and no people card", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const base = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "",
        chat: "Alex Rivera",
        chatId: "19:prasham",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: [],
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.slug, "alex-rivera");
      assert.equal(decision.caller.model.id, "composer-2.5");
    }
    const grok = await evaluateGuestMention({
      ...base,
      message: { ...base.message, text: "@agentg hi" },
    });
    assert.equal(grok.action, "start");
    assert.equal(grok.caller.model.id, "grok-4.7");
    assert.equal(grok.caller.forceGrok, true);
    for (let i = 0; i < HOURLY_LIMIT + 2; i += 1) {
      const slot = await takeGuestSlot({
        platform: "teams",
        personKey: "id:prasham dhruva",
        slug: "",
        now: FIVE_PM,
        statePath,
      });
      assert.equal(slot.overHourly, false);
      assert.equal(slot.overDaily, false);
    }
  });

  it("keeps Example Friend and Example Neighbor on Composer with no cap, and @agentg on Grok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const jeffery = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550122",
        text: "@agent hi",
      },
      contacts: [contact("Example Friend", "+15555550122")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < FRIEND_HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(jeffery);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.slug, "example-friend");
      assert.equal(decision.caller.model.id, "composer-2.5");
      assert.equal(decision.caller.model.params[0].value, "false");
    }
    const grok = await evaluateGuestMention({
      ...jeffery,
      message: { ...jeffery.message, text: "@agentg hi" },
    });
    assert.equal(grok.action, "start");
    assert.equal(grok.caller.model.id, "grok-4.7");
    assert.equal(grok.caller.forceGrok, true);

    const everette = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Example Neighbor",
        fromEmail: "",
        chat: "Example Neighbor",
        chatId: "19:everette",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: [],
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(everette);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.slug, "example-neighbor");
      assert.equal(decision.caller.model.id, "composer-2.5");
    }
  });

  it("keeps Fast off for Example Friend even without a people-card slug", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const decision = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550998",
        text: "@agent hi",
      },
      contacts: [contact("Example Friend", "+15555550998")],
      people: [],
      now: FIVE_PM,
      statePath: join(dir, "limits.json"),
    });
    assert.equal(decision.action, "start");
    assert.equal(decision.caller.model.id, "composer-2.5");
    assert.equal(
      decision.caller.model.params.find((p) => p.id === "fast")?.value,
      "false"
    );
  });

  it("sends a programmatic rate-limit action after the base hourly cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const base = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550888",
        text: "@agent hi",
      },
      contacts: [
        contact("Lev", "+15555550888", "lkosinsky@school.example"),
      ],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      assert.equal((await evaluateGuestMention(base)).action, "start");
    }
    const blocked = await evaluateGuestMention(base);
    assert.equal(blocked.action, "rate-limit");
    assert.equal(
      blocked.text,
      "Your hourly rate limit has been reached. Try again at 6:00 PM."
    );
  });

  it("gives Example Classmate no iMessage hourly cap until the boost ends, on Composer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-example-"));
    const statePath = join(dir, "limits.json");
    const example = {
      id: "people/example-classmate",
      kind: "person",
      name: "Example Classmate",
      fields: {
        aliases: ["Example Classmate"],
        emails: [],
        phones: ["+15555550444"],
      },
    };
    const during = new Date(NIKHIL_IMESSAGE_BOOST_FROM_MS + 60_000);
    const after = new Date(NIKHIL_IMESSAGE_BOOST_UNTIL_MS);
    assert.equal(exampleImessageBoostActive("example-classmate", "imessage", during), true);
    assert.equal(exampleImessageBoostActive("example-classmate", "teams", during), false);
    assert.equal(exampleImessageBoostActive("example-classmate", "imessage", after), false);
    assert.equal(
      exampleImessageBoostActive("example-classmate", "imessage", new Date(NIKHIL_IMESSAGE_BOOST_FROM_MS - 1)),
      false
    );

    const base = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550444",
        chatId: "+15555550444",
        text: "@agent hi",
        chat: "Example Classmate",
      },
      contacts: [contact("Example Classmate", "+15555550444")],
      people: [...PEOPLE, example],
      now: during,
      statePath,
    };
    for (let i = 0; i < HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.slug, "example-classmate");
      assert.equal(decision.caller.model.id, "composer-2.5");
    }

    const teams = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Example Classmate",
        fromEmail: "guest@school.example",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: [
        ...PEOPLE,
        {
          ...example,
          fields: {
            ...example.fields,
            emails: ["guest@school.example"],
          },
        },
      ],
      now: during,
      statePath,
    });
    assert.equal(teams.action, "start");
    assert.equal(teams.caller.model.id, "composer-2.5");

    const expired = await evaluateGuestMention({ ...base, now: after });
    assert.equal(expired.action, "start");
    assert.equal(expired.caller.model.id, "composer-2.5");
    for (let i = 1; i < HOURLY_LIMIT; i += 1) {
      assert.equal(
        (await evaluateGuestMention({ ...base, now: after })).action,
        "start"
      );
    }
    const blocked = await evaluateGuestMention({ ...base, now: after });
    assert.equal(blocked.action, "rate-limit");
  });

  it("allows any Teams 1:1 and other Teams groups; Class of 2028 is allowlisted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const stranger = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Sam Classmate",
        fromEmail: "sam@school.example",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(stranger.action, "start");
    assert.equal(stranger.caller.model.id, "composer-2.5");

    const otherGroup = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Sam Classmate",
        fromEmail: "sam@school.example",
        chat: "Robotics",
        chatType: "group",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(otherGroup.action, "start");
    assert.equal(otherGroup.caller.audience.kind, "group");
    assert.equal(otherGroup.caller.audience.threadLabel, "Robotics");

    const groupStranger = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Sam Classmate",
        fromEmail: "sam@school.example",
        chat: "Class of 2028",
        chatType: "group",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(groupStranger.action, "ignore");

    const groupPrasham = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "friend@school.example",
        chat: "Class of 2028",
        chatType: "group",
        text: "@agent hi",
        members: [{ name: "Alex Rivera" }, { name: "Sam Classmate" }],
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(groupPrasham.action, "start");
    assert.equal(groupPrasham.caller.model.id, "composer-2.5");
    assert.equal(groupPrasham.caller.audience.kind, "group");
    assert.equal(groupPrasham.caller.audience.threadLabel, "Class of 2028");
    assert.equal(groupPrasham.caller.audience.gradeWide, true);
    assert.deepEqual(groupPrasham.caller.audience.viewers, [
      "Alex Rivera",
      "Sam Classmate",
    ]);

    const groupFriend = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Example Friend",
        chat: "Class of 2028",
        chatType: "group",
        text: "@Agent ping",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(groupFriend.action, "start");
    assert.equal(groupFriend.caller.slug, "example-friend");

    const groupNeighbor = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Example Neighbor",
        fromEmail: "edeng@school.example",
        chat: "Class of 2028",
        chatType: "group",
        text: "@AGENT hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(groupNeighbor.action, "start");
    assert.equal(groupNeighbor.caller.slug, "example-neighbor");
  });

  it("leaves iMessage Class of 2028 groups alone and does not burn Teams quota on ignores", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-eval-"));
    const statePath = join(dir, "limits.json");
    const imessageGroup = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550999",
        chatId: "chat2028",
        chat: "Class of 2028",
        text: "@agent hi",
      },
      contacts: [contact("Sam", "+15555550999")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(imessageGroup.action, "start");

    const blocked = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Sam Classmate",
        fromEmail: "sam@school.example",
        chat: "Class of 2028",
        chatType: "group",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    assert.equal((await evaluateGuestMention(blocked)).action, "ignore");
    assert.equal((await evaluateGuestMention(blocked)).action, "ignore");

    const laterDm = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Sam Classmate",
        fromEmail: "sam@school.example",
        chat: "Sam",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(laterDm.action, "start");
    assert.equal(laterDm.caller.audience.kind, "dm");
  });

  it("ignores @agent and @agentg in the no-water group, including Alex", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-nowater-"));
    const statePath = join(dir, "limits.json");
    const everette = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550133",
        chatId: "chat551676954820656246",
        chat: "renamed",
        text: "@agent how do I fix this",
      },
      contacts: [contact("Example Neighbor", "+15555550133")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    assert.equal((await evaluateGuestMention(everette)).action, "ignore");
    everette.message = { ...everette.message, text: "@agentg who is that", chat: "🚱", chatId: "other" };
    assert.equal((await evaluateGuestMention(everette)).action, "ignore");

    const shivali = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+14259229452",
        chat: "🚱",
        chatId: "chat551676954820656246",
        text: "@agent help me",
      },
      contacts: [contact("Shivali", "+14259229452")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(shivali.action, "ignore");

    const prasham = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550111",
        chat: "🚱",
        chatId: "chat551676954820656246",
        text: "@agentg notes",
      },
      contacts: [contact("Alex", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(prasham.action, "ignore");

    const elsewhere = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550133",
        chat: "Example Neighbor",
        chatId: "+15555550133",
        text: "@agent hi",
      },
      contacts: [contact("Example Neighbor", "+15555550133")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(elsewhere.action, "start");
  });

  it("does not treat Yan fromMe as a guest", async () => {
    const decision = await evaluateGuestMention({
      platform: "imessage",
      message: { fromMe: true, handle: "+15555550111", text: "@agent" },
      contacts: [contact("Alex", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
    });
    assert.equal(decision.action, "ignore");
  });

  it("sends a rate-limit text without starting an agent", async () => {
    /** @type {object[]} */
    const sent = [];
    const { deliverGuestRateLimit } = await import("./guest-agent.js");
    const result = await deliverGuestRateLimit({
      platform: "imessage",
      message: {
        chat: "Sam",
        chatId: "+15555550999",
        handle: "+15555550999",
        text: "@agent hi",
        chatGuid: "guid-1",
      },
      text: "Your hourly rate limit has been reached. Try again at 6:00 PM.",
      sendIMessage: async (opts) => {
        sent.push(opts);
        return { ok: true };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /hourly rate limit/);
    assert.match(sent[0].text, /Sent by Yan's Personal Agent/);
    assert.equal(sent[0].chatGuid, "guid-1");
    assert.equal(sent[0].serverPost, true);
  });

  it("posts a Teams rate-limit text with serverPost so the worker does not swallow it", async () => {
    /** @type {object[]} */
    const sent = [];
    const { deliverGuestRateLimit } = await import("./guest-agent.js");
    const result = await deliverGuestRateLimit({
      platform: "teams",
      message: {
        chat: "Alex Rivera",
        chatId: "19:prasham@unq.gbl.spaces",
        text: "@agent hi",
      },
      text: "Your hourly rate limit has been reached. Try again at 1:00 PM.",
      sendTeamsMessage: async (opts) => {
        sent.push(opts);
        return { ok: true };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].serverPost, true);
    assert.equal(sent[0].chat, "19:prasham@unq.gbl.spaces");
  });

  it("gives JYPE iMessage @agent unlimited Composer and skips the hourly cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-jype-"));
    const statePath = join(dir, "limits.json");
    const base = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550111",
        chatId: "chat-jype",
        chat: "JYPE",
        text: "@agent notes",
      },
      contacts: [contact("Alex", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < FRIEND_HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.model.id, "composer-2.5");
      assert.equal(
        decision.caller.model.params.find((p) => p.id === "fast")?.value,
        "false"
      );
      assert.equal(decision.caller.workspace, "jype");
    }

    const stranger = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550999",
        chatId: "chat-jype",
        chat: "JYPE",
        text: "@agent hi",
      },
      contacts: [contact("Sam", "+15555550999")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(stranger.action, "ignore");
  });

  it("uses Composer 2.5 for the JYPE Teams group and still skips the hourly cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-jype-teams-"));
    const statePath = join(dir, "limits.json");
    assert.equal(jypeMentionModelSpec("teams").id, "composer-2.5");
    assert.equal(jypeMentionModelSpec("imessage").id, "composer-2.5");
    const base = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "friend@school.example",
        chat: "JYPE",
        chatType: "group",
        text: "@agent notes",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < FRIEND_HOURLY_LIMIT + 3; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.model.id, "composer-2.5");
      assert.equal(
        decision.caller.model.params.find((p) => p.id === "fast")?.value,
        "false"
      );
      assert.equal(decision.caller.workspace, "jype");
    }

    const dm = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "friend@school.example",
        chat: "Alex",
        chatType: "oneOnOne",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(dm.action, "start");
    assert.equal(dm.caller.model.id, "composer-2.5");
    assert.equal(dm.caller.workspace, undefined);
  });

  it("starts one Grok run for @agentg and skips the cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-agent-grok-"));
    const statePath = join(dir, "limits.json");
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      await takeGuestSlot({
        platform: "teams",
        personKey: "alex-rivera",
        slug: "alex-rivera",
        now: FIVE_PM,
        statePath,
      });
    }
    const teamsGroup = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Alex Rivera",
        fromEmail: "friend@school.example",
        chat: "JYPE",
        chatType: "group",
        text: "@agentg write the study guide",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(teamsGroup.action, "start");
    assert.equal(teamsGroup.caller.model.id, "grok-4.7");
    assert.equal(teamsGroup.caller.forceGrok, true);
    assert.equal(teamsGroup.caller.workspace, "jype");
    assert.equal(
      teamsGroup.caller.model.params.find((p) => p.id === "reasoning_effort")?.value,
      "high"
    );
    assert.equal(
      teamsGroup.caller.model.params.find((p) => p.id === "fast")?.value,
      "false"
    );

    const dm = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550111",
        chatId: "+15555550111",
        chat: "Alex",
        text: "hey @agentg",
      },
      contacts: [contact("Alex", "+15555550111")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(dm.action, "start");
    assert.equal(dm.caller.model.id, "grok-4.7");
    assert.equal(dm.caller.workspace, undefined);

    const stranger = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550999",
        chatId: "+15555550999",
        chat: "Sam",
        text: "@agentg hi",
      },
      contacts: [contact("Sam", "+15555550999")],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(stranger.action, "start");
    assert.equal(stranger.caller.model.id, "grok-4.7");
    assert.equal(stranger.caller.forceGrok, true);
  });

  it("gives Adi 10 @agentg turns an hour and leaves the daily cap for everyone else", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-adi-agentg-"));
    const statePath = join(dir, "limits.json");
    assert.equal(ADI_AGENTG_HOURLY, 10);
    assert.equal(agentgHourlyLimitFor("adi-levin"), 10);
    assert.equal(agentgHourlyLimitFor("", "email:adi_levin@icloud.com"), 10);
    assert.equal(agentgHourlyLimitFor("lev-kosinsky"), 0);
    assert.equal(knownGuestSlug({ email: "adi_levin@icloud.com" }), "adi-levin");
    assert.equal(knownGuestSlug({ email: "kid@example.com" }), "adi-levin");
    assert.equal(knownGuestSlug({ name: "Sunny Boy" }), "adi-levin");
    assert.equal(knownGuestSlug({ name: "Adi Levin" }), "adi-levin");

    const adi = {
      id: "people/adi-levin",
      kind: "person",
      name: "Adi Levin",
      fields: {
        aliases: ["Adi", "Sunny", "Sunny Boy", "Kid"],
        emails: ["kid@example.com"],
        phones: [],
      },
    };
    const base = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "adi_levin@icloud.com",
        chatId: "adi_levin@icloud.com",
        chat: "Adi",
        text: "@agentg hi",
      },
      contacts: [contact("Adi", "", "adi_levin@icloud.com")],
      people: [...PEOPLE, adi],
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < ADI_AGENTG_HOURLY; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.model.id, "grok-4.7");
      assert.equal(decision.caller.slug, "adi-levin");
    }
    const blocked = await evaluateGuestMention(base);
    assert.equal(blocked.action, "rate-limit");
    assert.equal(blocked.text, formatRateLimitMessage(formatRetryAt(FIVE_PM)));

    const composer = await evaluateGuestMention({
      ...base,
      message: { ...base.message, text: "@agent hi" },
    });
    assert.equal(composer.action, "start");
    assert.equal(composer.caller.model.id, "composer-2.5");

    const teams = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Adi Levin",
        fromEmail: "kid@example.com",
        chatType: "oneOnOne",
        text: "@agentg hi",
      },
      people: [...PEOPLE, adi],
      now: FIVE_PM,
      statePath,
    });
    assert.equal(teams.action, "start");
    assert.equal(teams.caller.model.id, "grok-4.7");

    const nextHour = await evaluateGuestMention({
      ...base,
      now: SIX_PM,
    });
    assert.equal(nextHour.action, "start");
    assert.equal(nextHour.caller.model.id, "grok-4.7");
  });

  it("gives Sunny and Yan's parents unlimited Composer and 10 @agentg an hour", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-family-composer-"));
    const statePath = join(dir, "limits.json");
    assert.equal(isUnlimitedComposerGuest("adi-levin"), true);
    assert.equal(isUnlimitedComposerGuest("rajasi-saha"), true);
    assert.equal(isUnlimitedComposerGuest("michael-levin"), true);
    assert.equal(isUnlimitedComposerGuest("id:mama"), true);
    assert.equal(agentgHourlyLimitFor("rajasi-saha"), 10);
    assert.equal(agentgHourlyLimitFor("michael-levin"), 10);
    assert.equal(agentgHourlyLimitFor("", "email:dad@example.com"), 10);
    assert.equal(knownGuestSlug({ name: "Mama" }), "rajasi-saha");
    assert.equal(knownGuestSlug({ name: "Michael Levin" }), "michael-levin");
    assert.equal(knownGuestSlug({ email: "parent@example.com" }), "rajasi-saha");

    for (let i = 0; i < HOURLY_LIMIT + 3; i += 1) {
      const slot = await takeGuestSlot({
        platform: "imessage",
        personKey: "rajasi-saha",
        slug: "rajasi-saha",
        now: FIVE_PM,
        statePath,
      });
      assert.equal(slot.overHourly, false);
      assert.equal(slot.useGrok, false);
    }

    const grok = {
      platform: "teams",
      message: {
        fromMe: false,
        from: "Rajasi Saha",
        fromEmail: "parent@example.com",
        chatType: "oneOnOne",
        text: "@agentg hi",
      },
      people: [],
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < ADI_AGENTG_HOURLY; i += 1) {
      const decision = await evaluateGuestMention(grok);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.slug, "rajasi-saha");
      assert.equal(decision.caller.model.id, "grok-4.7");
    }
    const blocked = await evaluateGuestMention(grok);
    assert.equal(blocked.action, "rate-limit");
    assert.equal(blocked.text, formatRateLimitMessage(formatRetryAt(FIVE_PM)));

    const composer = await evaluateGuestMention({
      ...grok,
      message: { ...grok.message, text: "@agent hi" },
    });
    assert.equal(composer.action, "start");
    assert.equal(composer.caller.model.id, "composer-2.5");

    const dad = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "dad@example.com",
        chatId: "dad@example.com",
        chat: "Michael",
        text: "@agentg hi",
      },
      contacts: [contact("Michael", "", "dad@example.com")],
      people: [],
      now: FIVE_PM,
      statePath,
    });
    assert.equal(dad.action, "start");
    assert.equal(dad.caller.slug, "michael-levin");
    assert.equal(dad.caller.model.id, "grok-4.7");
  });

  it("gives everyone else 5 @agentg turns a day and still applies the hourly cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-agentg-day-"));
    const statePath = join(dir, "limits.json");
    assert.equal(AGENTG_DAILY_LIMIT, 5);
    const people = PEOPLE;
    const base = {
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550888",
        chatId: "+15555550888",
        chat: "Lev",
        text: "@agentg hi",
      },
      contacts: [
        contact("Lev", "+15555550888", "lkosinsky@school.example"),
      ],
      people,
      now: FIVE_PM,
      statePath,
    };
    for (let i = 0; i < AGENTG_DAILY_LIMIT; i += 1) {
      const decision = await evaluateGuestMention(base);
      assert.equal(decision.action, "start");
      assert.equal(decision.caller.model.id, "grok-4.7");
      assert.equal(decision.caller.forceGrok, true);
    }
    const blocked = await evaluateGuestMention(base);
    assert.equal(blocked.action, "rate-limit");
    assert.equal(blocked.text, formatAgentgDailyLimitMessage());

    const plain = await evaluateGuestMention({
      ...base,
      message: { ...base.message, text: "@agent hi" },
    });
    assert.equal(plain.action, "start");
    assert.equal(plain.caller.model.id, "composer-2.5");

    const teams = await evaluateGuestMention({
      platform: "teams",
      message: {
        fromMe: false,
        from: "Lev Kosinsky",
        fromEmail: "lkosinsky@school.example",
        chatType: "oneOnOne",
        text: "@agentg hi",
      },
      people,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(teams.action, "rate-limit");
    assert.equal(teams.text, formatAgentgDailyLimitMessage());

    const run = guestRunModels({
      slug: "",
      displayName: "Sam",
      model: GUEST_GROK_SPEC,
      forceGrok: true,
    });
    assert.equal(run.fallback.id, "composer-2.5");
  });

  it("blocks a non-JYPE @agentg on the hourly cap without using a daily credit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-agentg-hour-"));
    const statePath = join(dir, "limits.json");
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      await takeGuestSlot({
        platform: "imessage",
        personKey: "lev-kosinsky",
        slug: "lev-kosinsky",
        now: FIVE_PM,
        statePath,
      });
    }
    const blocked = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550888",
        chatId: "+15555550888",
        chat: "Lev",
        text: "@agentg hi",
      },
      contacts: [
        contact("Lev", "+15555550888", "lkosinsky@school.example"),
      ],
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(blocked.action, "rate-limit");
    assert.match(blocked.text, /hourly rate limit/);
    const nextHour = await evaluateGuestMention({
      platform: "imessage",
      message: {
        fromMe: false,
        handle: "+15555550888",
        chatId: "+15555550888",
        chat: "Lev",
        text: "@agentg hi",
      },
      contacts: [
        contact("Lev", "+15555550888", "lkosinsky@school.example"),
      ],
      people: PEOPLE,
      now: SIX_PM,
      statePath,
    });
    assert.equal(nextHour.action, "start");
    assert.equal(nextHour.caller.model.id, "grok-4.7");
  });

  it("lets a WhatsApp JYPE phone call @agent and @agentg with no cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-wa-jype-"));
    const statePath = join(dir, "limits.json");
    const message = {
      fromMe: false,
      handle: "+15555550111",
      senderName: "Alex",
      chat: "Birthday",
      chatJid: "123@g.us",
      direct: false,
      text: "@agentg hey",
      jypeMember: true,
      jypeSlug: "alex-rivera",
    };
    for (let i = 0; i < 3; i += 1) {
      const run = await evaluateGuestMention({
        platform: "whatsapp",
        message,
        people: PEOPLE,
        now: FIVE_PM,
        statePath,
      });
      assert.equal(run.action, "start");
      assert.equal(run.caller.jypeMember, true);
      assert.equal(run.caller.forceGrok, true);
      assert.equal(run.caller.model.id, "grok-4.7");
      assert.equal(run.caller.slug, "alex-rivera");
    }
    const stored = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(statePath, "utf8")).catch(() => "{}"));
    assert.equal(stored.agentg, undefined);
    const plain = await evaluateGuestMention({
      platform: "whatsapp",
      message: { ...message, text: "@agent hey" },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(plain.action, "start");
    assert.equal(plain.caller.model.id, "composer-2.5");
    assert.equal(plain.caller.forceGrok, undefined);
  });

  it("does not treat a WhatsApp push name as a JYPE member", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-wa-name-"));
    const statePath = join(dir, "limits.json");
    const run = await evaluateGuestMention({
      platform: "whatsapp",
      message: {
        fromMe: false,
        handle: "+15555550999",
        senderName: "Alex",
        chat: "Birthday",
        chatJid: "123@g.us",
        text: "@agent hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(run.action, "start");
    assert.notEqual(run.caller.jypeMember, true);
    assert.equal(run.caller.model.id, "composer-2.5");
  });

  it("rate-limits a non-JYPE WhatsApp caller on the contact hourly cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-wa-hour-"));
    const statePath = join(dir, "limits.json");
    const message = {
      fromMe: false,
      handle: "+15555550888",
      senderName: "Lev Kosinsky",
      chat: "Birthday",
      chatJid: "123@g.us",
      text: "@agent hi",
    };
    for (let i = 0; i < HOURLY_LIMIT; i += 1) {
      const run = await evaluateGuestMention({
        platform: "whatsapp",
        message,
        people: PEOPLE,
        now: FIVE_PM,
        statePath,
      });
      assert.equal(run.action, "start");
    }
    const blocked = await evaluateGuestMention({
      platform: "whatsapp",
      message,
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(blocked.action, "rate-limit");
    assert.match(blocked.text, /hourly rate limit/);
  });

  it("shares the WhatsApp @agentg daily bag with iMessage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "guest-wa-day-"));
    const statePath = join(dir, "limits.json");
    for (let i = 0; i < AGENTG_DAILY_LIMIT; i += 1) {
      await takeGuestSlot({
        platform: "imessage",
        personKey: "lev-kosinsky",
        slug: "lev-kosinsky",
        now: FIVE_PM,
        statePath,
        agentg: true,
      });
    }
    const blocked = await evaluateGuestMention({
      platform: "whatsapp",
      message: {
        fromMe: false,
        handle: "+15555550888",
        senderName: "Lev Kosinsky",
        chat: "Lev",
        direct: true,
        text: "@agentg hi",
      },
      people: PEOPLE,
      now: FIVE_PM,
      statePath,
    });
    assert.equal(blocked.action, "rate-limit");
    assert.equal(blocked.text, formatAgentgDailyLimitMessage());
  });
});
