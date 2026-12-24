# Local LLM backend

Express API in [`server/`](../server/) proxies chat to **LM Studio** on the Mac (`http://127.0.0.1:1234/v1`, model `openai/gpt-oss-20b`).

## Endpoints

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| `GET` | `/health` | none | Service + LM Studio probe |
| `POST` | `/api/chat` | Bearer JWT | Body: `{ messages: [{role, content}, ...] }` |

`/api/chat` is the public site chatbot (`server/site-chat.js`). Each question gets the matching sections of `yan.md` and goes to gpt-oss as a plain completion. There is no agent and there are no tools. When LM Studio is down the visitor gets a 503 with a short message. Never add an agent as a fallback, because anyone can write here.

JWT claims: issuer `yanylevin-next`, audience `yanylevin-mac-api`. Secret is `AUTH_SECRET` in `server/.env` (must match Vercel `NEXTAUTH_SECRET`).

## Test the public chatbot

The server saves every prompt to `chat-log.md`, and the dashboard shows them in its Chat Log. A tester hides their own chats before they finish, so the Chat Log holds only real ones.

1. In a direct request, send your own `sessionId` with 8 to 12 letters, digits, or dashes, such as `"sessionId": "test-4f9c21"`. The site makes its own session id.
2. When you are done testing, run `node server/chat-log-hide.js list` on the Mac Studio. It prints the last 20 turns, oldest first: state, time, session, browser, and prompt. `list 60` prints more.
3. Hide each chat you sent: `node server/chat-log-hide.js hide test-4f9c21`. A session hides all the turns it has so far. For a chat with no session, pass its time in quotes, exactly as `list` prints it.
4. Read the prompts it prints. If one is not yours, bring it back with `show`.

Hide only chats you sent. If you are not sure, leave the chat showing and tell the user.

`node server/chat-log-hide.js show <session or time>` brings a chat back. `hide` and `show` add lines to `chat-log-hidden.jsonl`, next to `chat-log.md`, and the log keeps every turn. The dashboard follows on its next load, with no restart. A request cannot hide itself, so a visitor cannot keep a chat from the owner.

## Env

Copy [`server/.env.example`](../server/.env.example) → `server/.env`. Defaults:

- `PORT=3004`
- `LM_STUDIO_BASE_URL=http://127.0.0.1:1234/v1`
- `LM_STUDIO_MODEL=openai/gpt-oss-20b`

## Run

```bash
cd $HOME/yanylevin_agentic_framework
npm install --prefix server
npm run server
```

See also [`STARTUP.md`](./STARTUP.md) and [`PUBLIC_TUNNEL.md`](./PUBLIC_TUNNEL.md).
