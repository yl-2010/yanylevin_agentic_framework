---
name: daily-news
description: Yan's Daily Briefing. Use to compile it, to answer a follow-up about its news, or when he gives feedback on the news picks.
---

# Daily news

Yan's morning Daily Briefing. Only his. The server compiles it with `server/daily-briefing-agent.js`, or by hand with `npm run daily-briefing`:

1. **News draft**: this file.
2. **Agent recap**: `.claude/skills/agent-recap/SKILL.md`.
3. **Assemble**: `assemble.md` next to this file writes the todo and `taste.md`.

`daily-briefing/` in the home folder has `profile.md` (standing context), `preferences.md` (Yan's written feedback, append only), and `taste.md` (learned taste, rewritten each morning). The briefing is `todos/<date>-daily-briefing/todo.json`.

## Sources

These rules hold for the briefing and for every news question in a chat.

- **Use** wires and outlets with their own reporting, such as AP, Reuters, and the BBC.
- List here the outlets the operator wants, and the ones to leave out.

## Say what was said

Yan reads the news as an adult, and he asked for this on 2026-12-30. It holds for the briefing and for every news question in a chat.

- Quote people and name things as they were actually said. A swear word, a slur, or a blunt term that is part of the story goes in, spelled out. When the word is the news, it belongs in the `quote` or the `lead`.
- Never mask a word, drop it, start or end a quote around it, or hint at it with "used a slur" or "an expletive". That day's story did both: it cut the first sentence off a quote, then said the man "used a slur".
- If a source masked the word, find it in another source. Never guess it. If no source prints it, say that.

## News draft

1. Read the three files above and the `dailyBriefing` todos of the last 7 days: titles, bodies, and votes. A vote of `up` means more of this, `down` means less, and `null` is neutral, which is a real rating.
2. Pick about 10 good stories (9 to 12). Quality beats coverage. Ask whether Yan would want it this morning.
3. Do not repeat a topic from the last 7 days unless something really happened. Then start the title with "New:", open with what is new, and put what was known in one `before` part. Never copy an old capsule.
4. Write only the draft file the prompt names. Do not write the todo or `taste.md`, and do not unslop.
5. Run `node server/briefing-text.js <the draft file>`. It fills in `body` and prints what to fix. Fix each line it prints, then run it again.

```json
{
  "capsules": [
    {
      "id": "short-kebab-slug",
      "category": "tech",
      "title": "Headline, sentence case",
      "parts": [
        { "kind": "lead", "text": "What happened, in one or two short sentences." },
        { "kind": "figures", "items": [{ "value": "$9 million", "label": "what the city says it is worth" }, { "value": "$2 million", "label": "the price" }] },
        { "kind": "point", "text": "One more fact, with its **key phrase** marked." },
        { "kind": "next", "text": "What happens next, and when." }
      ],
      "vote": null,
      "citations": [{ "name": "The Verge", "url": "https://www.theverge.com/..." }]
    }
  ],
  "citations": [{ "name": "The Verge", "url": "https://www.theverge.com/..." }]
}
```

- Each `id` is unique that day. `category` is `global`, `us`, `politics`, `wa`, `local`, `pop`, `tech`, `markets`, or `other`.
- Every capsule needs citations. The top-level list has every source once, sorted by name.
- Never invent a story or a source. Use commas and periods in titles and text.
- Do not write `body`. Code makes it from `parts`, for the places that show only text.

### Write it to be read at a glance

Yan asked for this on 2026-12-23: "I want more fancy text formatting in general so it's easier to read quickly and parse, instead of one giant block of uniform text." You know the story, so you decide what stands out. Every page that shows the briefing uses your `parts`, and none of them picks again.

| Part | What it is | Most |
|---|---|---|
| `lead` | Always first. The news itself, with what the title leaves out | 1, 30 words |
| `figures` | Numbers that tell the story by themselves, shown very large. Two or three side by side make a comparison or a before and after, so put them in that order and in the same unit | 1 row of 3 |
| `quote` | Words that are the news. `text` has the quote marks, and `by` says who said it | 1, 32 words |
| `point` | One fact in one or two short sentences, with who or what it is about near the front | 4, 32 words each |
| `before` | The background: what was already known before this news. A new fact is a `point`. Shown quietly, near the end | 1, 30 words |
| `next` | What happens next, with the day or time | 1, 30 words |

- Pick the parts the story needs, and leave out the rest. A vote or a sale has figures. A death has a lead and a few points. A war gets no large number for the dead. Three stories in a row with the same parts look uniform again.
- A figure is a number up to 16 characters, such as `$13 billion`, `62%`, or `22.5 hours`, and a label of 1 to 9 words that makes sense by itself. One number that matters little stays in a sentence.
- `**` marks a key phrase: the name, number, or day he would look for. One in a part at most, 5 words at most, and 3 in a story. Many parts need none.
- Say each fact one time. A number in `figures` does not come again in a `point`.
- The parts hold everything a good paragraph would: about 60 to 100 words, with the same facts, names, and doubts. Short does not mean less.

## What he likes

A guide, not a quota. Never stretch a story to fill a slot, and include one that is not listed when he would want it.

- Global and US breaking news
- US politics: light, factual, not a rant
- Only major pop culture
- Tech: Apple, Rivian, Meta, OpenAI, Anthropic, SpaceXAI, and other significant tech
- Anything relevant from `profile.md` or `taste.md`
- Science, space, aviation, EVs, health, and the like, when you think he would enjoy it

## Feedback from Yan

When Yan says the briefing should change, append a dated bullet to the bottom of `preferences.md`. You may also add it to `taste.md` right away. Do not tag a briefing todo as schoolwork or attach it to a class or project.
