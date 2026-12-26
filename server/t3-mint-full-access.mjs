/**
 * Mint the same full-access MCP client `t3 thread` uses.
 *
 * `t3 auth session issue` cannot set a runtime ceiling, so those bearers stay
 * approval-required and full-access launch or interrupt comes back
 * runtime_mode_escalation_denied. This process is the T3 desktop binary
 * (ELECTRON_RUN_AS_NODE) so it can call issueMcpClientSession in-process
 * against the agent-home data dir. Stdout is one JSON line. Do not log it.
 *
 * The desktop app and the agent-home server have to be on the same version.
 * When the app is newer and has database migrations, T3 refuses to open the
 * database here until the server is updated.
 */

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const home = process.env.T3_AGENT_HOME || join(homedir(), ".t3-agent");

function distDir() {
  return join(dirname(process.execPath), "../Resources/app.asar/apps/server/dist");
}

/** A minified name, which can hold a "$". */
const ID = "[\\w$]+";

function escaped(name) {
  return name.replaceAll("$", "\\$");
}

function locateBinding(source, local) {
  const name = escaped(local);
  const found =
    new RegExp(`(?:import\\{|,)(${ID}) as ${name}(?:,|\\})`).exec(source) ||
    new RegExp(`import\\{(?:[^}]*,)?(${name})(?:,[^}]*)?\\}from`).exec(source);
  if (!found) throw new Error(`t3 CLI does not import ${local}`);
  const from = source.slice(found.index).match(/\}from"(\.\/[^"]+)"/);
  if (!from) throw new Error(`t3 CLI import for ${local} has no module`);
  return { exported: found[1], specifier: from[1] };
}

function named(mod, name) {
  const hits = Object.values(mod).filter((value) => typeof value === "function" && value.name === name);
  if (hits.length !== 1) throw new Error(`t3 bundle has ${hits.length} functions named ${name}`);
  return hits[0];
}

function runPromise(mod) {
  for (const value of Object.values(mod)) {
    if (typeof value !== "function" || value.length !== 2) continue;
    const src = value.toString();
    if (src.includes("causeSquash") && src.includes(".then(")) return value;
  }
  throw new Error("t3 bundle has no runPromise");
}

function agentPaths(baseDir) {
  const stateDir = join(baseDir, "userdata");
  const logsDir = join(stateDir, "logs");
  const caches = join(baseDir, "caches");
  const providerLogsDir = join(logsDir, "provider");
  return {
    stateDir,
    dbPath: join(stateDir, "statev2.sqlite"),
    keybindingsConfigPath: join(stateDir, "keybindings.json"),
    settingsPath: join(stateDir, "settings.json"),
    environmentThemesDir: join(stateDir, "themes"),
    providerStatusCacheDir: caches,
    worktreesDir: join(baseDir, "worktrees"),
    workflowsDir: join(baseDir, "workflows"),
    worktreeCheckoutCacheDir: join(caches, "worktree-checkouts"),
    attachmentsDir: join(stateDir, "attachments"),
    browserArtifactsDir: join(stateDir, "browser-artifacts"),
    logsDir,
    serverTracePath: join(logsDir, "server.trace.ndjson"),
    providerLogsDir,
    providerEventLogPath: join(providerLogsDir, "events.log"),
    terminalLogsDir: join(logsDir, "terminals"),
    anonymousIdPath: join(stateDir, "anonymous-id"),
    environmentIdPath: join(stateDir, "environment-id"),
    serverRuntimeStatePath: join(stateDir, "server-runtime.json"),
    secretsDir: join(stateDir, "secrets"),
  };
}

function expiryMs(expiresAt) {
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) return expiresAt;
  if (expiresAt && typeof expiresAt === "object") {
    if (typeof expiresAt.epochMilliseconds === "number") return expiresAt.epochMilliseconds;
    if (typeof expiresAt.millis === "number") return expiresAt.millis;
  }
  if (typeof expiresAt === "string") {
    const ms = Date.parse(expiresAt);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now() + 29 * 24 * 60 * 60 * 1000;
}

function ceilingOf(token) {
  const payload = String(token).split(".")[0];
  const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  return json?.rtc || "";
}

const modules = new Map();

async function loadModule(dist, specifier) {
  if (modules.has(specifier)) return modules.get(specifier);
  const mod = await import(join(dist, specifier));
  modules.set(specifier, mod);
  return mod;
}

async function binding(dist, source, local) {
  const { exported, specifier } = locateBinding(source, local);
  const mod = await loadModule(dist, specifier);
  const value = mod[exported];
  if (value == null) throw new Error(`t3 export ${exported} from ${specifier} is missing`);
  return value;
}

/** Since 0.1.18 the auth module comes from a dynamic import: `s=yield*x(()=>import("./EnvironmentAuth-….mjs"))`. */
const MINT_CALL = new RegExp(
  `(${ID})=yield\\*(${ID})\\.EnvironmentAuth,${ID}=yield\\*${ID}\\(\\1\\.issueMcpClientSession\\(\\{[^}]*access:\`full-access\``
);

/** The chunk that holds the `t3 thread` mint. */
async function findMint(dist, names) {
  for (const name of names) {
    if (!/^thread-.*\.mjs$/.test(name)) continue;
    const source = await readFile(join(dist, name), "utf8");
    const tagMatch = source.match(MINT_CALL);
    if (tagMatch) return { source, tagMatch };
  }
  throw new Error("t3 thread no longer mints with issueMcpClientSession");
}

/** Another process can hold the write lock for a moment. */
function databaseIsBusy(err) {
  for (let cause = err, depth = 0; cause && depth < 10; cause = cause.cause ?? cause.reason, depth += 1) {
    if (cause.errcode === 5 || /database is locked/i.test(String(cause.message || ""))) return true;
  }
  return false;
}

async function main() {
  const dist = distDir();
  const names = await readdir(dist);
  const cliName = names.find((name) => name.startsWith("binCli-") && name.endsWith(".mjs"));
  if (!cliName) throw new Error("t3 CLI bundle was not in the desktop app");
  const cliSource = await readFile(join(dist, cliName), "utf8");
  const { source, tagMatch } = await findMint(dist, names);
  const provideMatch = source
    .slice(tagMatch.index, tagMatch.index + 1200)
    .match(
      /(\w+)\((\w+)\.layerRuntime\.pipe\((\w+)\((\w+)\((\w+)\)\),(\w+)\((\w+)\((\w+),(\w+)\)\)\)\)/
    );
  if (!provideMatch || provideMatch[2] !== tagMatch[2]) throw new Error("t3 thread mint no longer provides its auth layer");
  const authImport = source
    .slice(0, tagMatch.index)
    .match(new RegExp(`[ ,]${escaped(tagMatch[2])}=yield\\*${ID}\\(\\(\\)=>import\\(\`(\\./[^\`]+)\`\\)\\)[^]{0,80}$`));
  if (!authImport) throw new Error("t3 thread no longer imports its auth module");
  const [, provideName, , layerProvideName, configLayerName, , , succeedName, logTagName] =
    provideMatch;

  const runAt = cliSource.indexOf("function runCli()");
  const run = cliSource.slice(runAt, runAt + 1000);
  const runProvide = run.match(/,(\w+)\((\w+)\),/);
  if (!runProvide) throw new Error("t3 runCli no longer provides a platform layer");
  const platformDef = cliSource.match(
    new RegExp(`${runProvide[2]}=(\\w+)\\((\\w+),(\\w+),(\\w+),(\\w+)\\)`)
  );
  if (!platformDef) throw new Error("t3 platform layer was not a four-part merge");

  const { EnvironmentAuth, layerRuntime: authLayer } = await loadModule(dist, authImport[1]);
  if (!EnvironmentAuth || !authLayer) throw new Error(`t3 auth module ${authImport[1]} has no auth layer`);
  const provide = await binding(dist, source, provideName);
  const layerProvide = await binding(dist, source, layerProvideName);
  const configLayer = await binding(dist, source, configLayerName);
  const succeed = await binding(dist, source, succeedName);
  const logTag = await binding(dist, source, logTagName);
  const mergeAll = await binding(dist, cliSource, platformDef[1]);
  const platform = mergeAll(
    await binding(dist, cliSource, platformDef[2]),
    await binding(dist, cliSource, platformDef[3]),
    await binding(dist, cliSource, platformDef[4]),
    await binding(dist, cliSource, platformDef[5])
  );

  const schema = await loadModule(dist, locateBinding(source, provideName).specifier);
  const gen = named(schema, "gen");
  const runPromiseFn = runPromise(schema);
  const provideService = named(schema, "provideService");

  const otlpExport = { protocol: undefined, headers: {}, exportIntervalMs: undefined };
  const config = {
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1000,
    traceMaxBytes: 0xa00000,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: otlpExport,
    otlpMetricsExport: otlpExport,
    otlpLogsExport: otlpExport,
    otelEnvironment: { disabled: true, warnings: [], resourceAttributes: {} },
    mode: "web",
    port: 4773,
    host: "127.0.0.1",
    cwd: home,
    baseDir: home,
    ...agentPaths(home),
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopTelemetryControlFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    resourceMonitorPath: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  };
  const authed = layerProvide(
    layerProvide(authLayer, configLayer(config)),
    succeed(logTag, "Error")
  );
  const program = provideService(
    provide(provide(gen(function* () {
      const auth = yield* EnvironmentAuth;
      return yield* auth.issueMcpClientSession({
        label: "yanylevin-agent-worker",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
    }), authed), platform),
    logTag,
    "Error"
  );

  let issued;
  for (let attempt = 1; !issued; attempt += 1) {
    try {
      issued = await runPromiseFn(program);
    } catch (err) {
      if (attempt === 5 || !databaseIsBusy(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  const token = String(issued?.token || "");
  const ceiling = token ? ceilingOf(token) : "";
  if (ceiling !== "full-access") {
    throw new Error(`full-access mint returned ceiling ${ceiling || "missing"}`);
  }
  process.stdout.write(`${JSON.stringify({ token, exp: expiryMs(issued.expiresAt) })}\n`);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
