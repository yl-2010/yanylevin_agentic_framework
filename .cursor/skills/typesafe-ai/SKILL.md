---
name: typesafe-ai
description: Write code that uses TypeSafe Jev for a typed yes or no, choice, or score. Not for chat, writing, or summaries.
---

# TypeSafe Jev in this repo

Jev takes state and questions and returns typed answers. Code owns the workflow. Do not ask it to write prose.

Read the official skill first, `.agents/skills/typesafe-ai/SKILL.md`, then the live docs it names: the [index](https://docs.typesafe.ai/llms.txt), the [JS SDK](https://docs.typesafe.ai/sdk/javascript.md), and the [HTTP API](https://docs.typesafe.ai/api.md). The docs win on API shape. This file wins on where things live here.

- Key: `TYPESAFE_API_KEY` in `server/.env`. Never commit it or send it to a browser.
- Client: `server/typesafe.js`, which also exports `choice`, `noul`, `score`, and `TypeSafeClient`. The default model is `jev-latest`.
- Test it: `npm run typesafe`, or `node --env-file=server/.env server/typesafe.js ping`.
- A working example: `server/apple-mail-file.js`, which files mail as `college`, `security`, or `other`.

```js
import { systemOne, choice, noul } from "./typesafe.js";

const { answers } = await systemOne({
  state: { subject: "Re: invoice", snippet: "charged twice" },
  questions: {
    is_billing: noul("Is this about billing or payments?"),
    bucket: choice("Which bucket?", {
      billing: "Payments, invoices, refunds",
      other: "Anything else",
    }),
  },
});
```

- Ask independent questions in one request. They run in parallel and cannot see each other.
- `choice` and `score` return a `confidence`. `noul` is only a yes probability from 0 to 1. Put thresholds in code, not in the prompt.
