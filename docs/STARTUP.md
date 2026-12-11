# Startup

Express listens on `127.0.0.1:3004`. Optional local model on `127.0.0.1:1234`. Do not publish port 1234.

```bash
cp server/.env.example server/.env
npm install --prefix server
npm run server
```

`GET /health` should return 200.

LaunchAgent templates live in `deploy/launchagents/`. Rename the labels before you load them. The cloudflared example is `deploy/cloudflared/config.example.yml`.
