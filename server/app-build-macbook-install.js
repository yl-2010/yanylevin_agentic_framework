/**
 * Installs the MacBook Xcode listener as a LaunchAgent. Refuses to run on
 * the Studio. The token is the OneDrive file the Studio API creates. This
 * does not print it.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir, hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { appBuildTokenPath } from "./app-devices.js";

const LABEL = "com.example.personalagent-build-macbook";

function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (buf) => {
      stderr += buf;
    });
    child.on("error", (err) => resolve({ code: 1, stderr: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });
}

function xml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function tokenReady() {
  try {
    const text = (await readFile(appBuildTokenPath(), "utf8")).trim();
    return text.length >= 32;
  } catch {
    return false;
  }
}

async function main() {
  if (/studio/i.test(hostname())) {
    console.error("This installer runs on the MacBook, not the Studio.");
    process.exit(1);
  }
  if (!(await tokenReady())) {
    console.error("app build token is not on this Mac yet");
    process.exit(75);
  }

  const nodeBin =
    ["/opt/homebrew/bin/node", "/usr/local/bin/node"].find((candidate) => existsSync(candidate)) ||
    process.execPath;
  const script = fileURLToPath(new URL("./app-build-macbook.js", import.meta.url));
  const plistPath = path.join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  const logDir = path.join(homedir(), "Library", "Logs", "yanylevin");
  await mkdir(path.dirname(plistPath), { recursive: true });
  await mkdir(logDir, { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${xml(path.resolve(path.dirname(script), ".."))}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodeBin)}</string>
    <string>${xml(script)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(path.join(logDir, "app-build-macbook.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(logDir, "app-build-macbook.log"))}</string>
</dict>
</plist>
`;
  await writeFile(plistPath, plist);
  const domain = `gui/${process.getuid()}`;
  await run("launchctl", ["bootout", domain, plistPath]);
  const boot = await run("launchctl", ["bootstrap", domain, plistPath]);
  if (boot.code !== 0 && !/already bootstrapped/i.test(boot.stderr)) {
    console.error(boot.stderr.trim() || "launchctl bootstrap failed");
    process.exit(boot.code || 1);
  }
  await run("launchctl", ["enable", `${domain}/${LABEL}`]);
  const start = await run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]);
  if (start.code !== 0) {
    console.error(start.stderr.trim() || "launchctl kickstart failed");
    process.exit(start.code || 1);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, host: hostname() })}\n`);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
