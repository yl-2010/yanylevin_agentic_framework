# Startup

Express listens on `127.0.0.1:3004`. Optional local model on `127.0.0.1:1234`. Do not publish port 1234.

```bash
cp server/.env.example server/.env
npm install --prefix server
npm run server
```

`GET /health` should return 200.

LaunchAgent templates live in `deploy/launchagents/`. Rename the labels before you load them. The cloudflared example is `deploy/cloudflared/config.example.yml`.

## Lean agent sessions (T3 runtime)

With `AGENT_RUNTIME=t3`, agents run Claude Code through their own T3 home, `~/.t3-agent`. `deploy/t3-agent-home/claude-settings.json` takes out the Claude Code tools, skills, and connectors they have no use for. Your own Claude Code sessions do not read it.

Copy it to `~/.t3-agent/userdata/claude-settings.json`. Then, in `~/.t3-agent/userdata/settings.json`, set `providerInstances.claudeAgent.config.launchArgs` to `--settings <full path of the copy>` and `enableAgentBrowserAccess` to `false`. Do that while no agent is running, because T3 cuts off the running ones. Agents fail to start if the file is missing.
