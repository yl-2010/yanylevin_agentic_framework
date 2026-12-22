---
name: daily-news
description: Yan's Daily Briefing. Use to compile it, to answer a follow-up about its news, or when he gives feedback on the news picks.
---

# Daily news

Yan's morning Daily Briefing. Only his. The server compiles it with `server/daily-briefing-agent.js`, or by hand with `npm run daily-briefing`:

1. **News draft**: this file.
2. **Agent recap**: `.cursor/skills/agent-recap/SKILL.md`.
3. **Assemble**: `assemble.md` next to this file writes the todo and `taste.md`.

`daily-briefing/` in the home folder has `profile.md` (standing context), `preferences.md` (Yan's written feedback, append only), and `taste.md` (learned taste, rewritten each morning). The briefing is `todos/<date>-daily-briefing/todo.json`.

## Sources

These rules hold for the briefing and for every news question in a chat.

- **Use** credible left-leaning outlets (NYT, Washington Post, NPR, The Atlantic, The Guardian) and credible independents and wires (AP, Reuters, BBC, ProPublica, Seattle Times, The Verge, Ars Technica, Bloomberg).
- **The Wall Street Journal** is the most right-leaning source allowed.
- **Never** use anything to the right of it: NY Post, Newsmax, OANN, Daily Wire, Breitbart, Washington Examiner, National Review, Daily Caller. Never Fox News, Fox Business, or anything else from Fox.

## News draft

1. Read the three files above and the `dailyBriefing` todos of the last 7 days: titles, bodies, and votes. A vote of `up` means more of this, `down` means less, and `null` is neutral, which is a real rating.
2. Pick about 10 good stories (9 to 12). Quality beats coverage. Ask whether Yan would want it this morning.
3. Do not repeat a topic from the last 7 days unless something really happened. Then say in one line what was known, and start the new part with "New:". Never copy an old capsule.
4. Write only the draft file the prompt names. Do not write the todo or `taste.md`, and do not unslop.

```json
{
  "capsules": [
    {
      "id": "short-kebab-slug",
      "category": "tech",
      "title": "Headline, sentence case",
      "body": "2 to 4 short factual sentences.",
      "vote": null,
      "citations": [{ "name": "The Verge", "url": "https://www.theverge.com/..." }]
    }
  ],
  "citations": [{ "name": "The Verge", "url": "https://www.theverge.com/..." }]
}
```

- Each `id` is unique that day. `category` is `global`, `us`, `politics`, `wa`, `local`, `pop`, `tech`, `markets`, or `other`.
- Every capsule needs citations. The top-level list has every source once, sorted by name.
- Never invent a story or a source. Use commas and periods in titles and bodies.

## What he likes

A guide, not a quota. Never stretch a story to fill a slot, and include one that is not listed when he would want it.

- Global and US breaking news
- US politics: light, left-leaning, factual, not a rant
- Washington state
- Only major pop culture
- Tech: Apple, Rivian, Meta, OpenAI, Anthropic, SpaceXAI, and other significant tech
- Anything relevant from `profile.md` or `taste.md`
- Science, space, aviation, EVs, health, and the like, when you think he would enjoy it

## Feedback from Yan

When Yan says the briefing should change, append a dated bullet to the bottom of `preferences.md`. You may also add it to `taste.md` right away. Do not tag a briefing todo as schoolwork or attach it to a class or project.
