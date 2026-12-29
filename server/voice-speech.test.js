import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SPEECH_PORT,
  assertLocalSpeechUrl,
  speechUrl,
  forgetMouth,
  mouthTurn,
  stepMouth,
  speechHealth,
  speakText,
} from "./voice-speech-client.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PY = join(REPO, "server", "voice-speech.py");
const DOWNLOAD = join(REPO, "server", "download-voice-models.py");
const savedUrl = process.env.VOICE_SPEECH_URL;
const savedPort = process.env.VOICE_SPEECH_PORT;
const savedNarrator = process.env.VOICE_NARRATOR_URL;

afterEach(() => {
  forgetMouth();
  if (savedUrl === undefined) delete process.env.VOICE_SPEECH_URL;
  else process.env.VOICE_SPEECH_URL = savedUrl;
  if (savedPort === undefined) delete process.env.VOICE_SPEECH_PORT;
  else process.env.VOICE_SPEECH_PORT = savedPort;
  if (savedNarrator === undefined) delete process.env.VOICE_NARRATOR_URL;
  else process.env.VOICE_NARRATOR_URL = savedNarrator;
});

function loud16(samples = 2134) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(12000, i * 2);
  return buf;
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function frameResponse(frames) {
  return JSON.stringify({
    ok: true,
    frames: frames.map((frame) => ({
      index: frame.index ?? 0,
      text: frame.text || "",
      sampleRate: 24000,
      speaking: Boolean(frame.speaking),
      yielded: Boolean(frame.yielded),
      cut: Boolean(frame.cut),
      audio: frame.audio || "",
    })),
  });
}

describe("voice speech URL", () => {
  it("stays on 127.0.0.1 and the default port", () => {
    delete process.env.VOICE_SPEECH_URL;
    delete process.env.VOICE_SPEECH_PORT;
    assert.equal(SPEECH_PORT, 3016);
    assert.equal(speechUrl(), "http://127.0.0.1:3016");
    assert.equal(assertLocalSpeechUrl("http://127.0.0.1:3016/health"), "http://127.0.0.1:3016");
  });

  it("rejects a public host, https, and 0.0.0.0", () => {
    assert.throws(() => assertLocalSpeechUrl("https://api.yanylevin.com/voice"), /127\.0\.0\.1/);
    assert.throws(() => assertLocalSpeechUrl("http://0.0.0.0:3016"), /127\.0\.0\.1/);
    assert.throws(() => assertLocalSpeechUrl("http://localhost:3016"), /127\.0\.0\.1/);
    process.env.VOICE_SPEECH_URL = "http://example.com:3016";
    assert.throws(() => speechUrl(), /127\.0\.0\.1/);
  });
});

describe("spoken replies", () => {
  const speaker = (status, name, asked) =>
    listen((req, res) => {
      asked.push(`${name} ${req.url}`);
      req.resume();
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { ok: true, sampleRate: 24000, audio: Buffer.from(name).toString("base64") } : { error: "narrator-down" }));
    });

  for (const [name, status, said] of [
    ["the narrator speaks", 200, "narrator"],
    ["Dan steps in when the narrator fails", 503, "dan"],
    ["Dan steps in when the narrator is down", 0, "dan"],
  ]) {
    it(name, async () => {
      const asked = [];
      const narrator = await speaker(status || 200, "narrator", asked);
      const dan = await speaker(200, "dan", asked);
      if (!status) await closeServer(narrator.server);
      process.env.VOICE_NARRATOR_URL = narrator.url;
      process.env.VOICE_SPEECH_URL = dan.url;
      try {
        const { pcm, sampleRate } = await speakText("Hello.");
        assert.equal(pcm.toString(), said);
        assert.equal(sampleRate, 24000);
        assert.deepEqual(asked, status === 503 ? ["narrator /speak", "dan /speak"] : [`${said} /speak`]);
      } finally {
        if (status) await closeServer(narrator.server);
        await closeServer(dan.server);
      }
    });
  }
});

describe("mouth client", () => {
  it("yields the model frame and stops when the model yields", async () => {
    let steps = 0;
    const { server, url } = await listen((req, res) => {
      if (req.url === "/mouth/open") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(frameResponse([{ index: 0 }]));
        return;
      }
      steps += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (steps === 1) {
        res.end(frameResponse([{ index: 1 }]));
        return;
      }
      if (steps === 2) {
        res.end(
          frameResponse([
            {
              index: 2,
              text: "from-haru",
              speaking: true,
              audio: Buffer.from([0, 1, 0, 1]).toString("base64"),
            },
          ])
        );
        return;
      }
      res.end(frameResponse([{ index: 3, yielded: true }]));
    });
    process.env.VOICE_SPEECH_URL = url;
    try {
      const frames = [];
      for await (const frame of mouthTurn(loud16(), { silenceFrames: 10 })) frames.push(frame);
      assert.equal(frames.some((frame) => frame.text === "from-haru"), true);
      assert.equal(frames.some((frame) => frame.speaking && frame.pcm.length === 4), true);
      assert.equal(frames.at(-1).yielded, true);
      assert.equal(frames.at(-1).speaking, false);
      assert.ok(steps < 10);
    } finally {
      await closeServer(server);
    }
  });

  it("stops when the model cuts on the caller's frame", async () => {
    const { server, url } = await listen((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/mouth/open") {
        res.end(frameResponse([{ index: 0 }]));
        return;
      }
      res.end(frameResponse([{ index: 1, cut: true, yielded: true }]));
    });
    process.env.VOICE_SPEECH_URL = url;
    try {
      const frames = [];
      for await (const frame of mouthTurn(loud16())) frames.push(frame);
      assert.equal(frames.at(-1).cut, true);
      assert.equal(frames.filter((frame) => frame.speaking).length, 0);
    } finally {
      await closeServer(server);
    }
  });

  it("does not call out when the URL is public", async () => {
    process.env.VOICE_SPEECH_URL = "https://speech.example/v1";
    await assert.rejects(
      async () => {
        for await (const _frame of mouthTurn(loud16())) {
          /* unused */
        }
      },
      (err) => err.code === "speech-url"
    );
  });

  it("stays quiet when the model is not loaded", async () => {
    const { server, url } = await listen((req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "haru-not-loaded" }));
    });
    process.env.VOICE_SPEECH_URL = url;
    try {
      await assert.rejects(
        async () => {
          for await (const _frame of mouthTurn(loud16())) {
            /* unused */
          }
        },
        (err) => err.code === "haru-not-loaded"
      );
    } finally {
      await closeServer(server);
    }
  });
});

describe("voice-speech.py", () => {
  it("refuses to bind anything except 127.0.0.1", () => {
    const result = spawnSync("python3", [PY, "--fake", "--host", "0.0.0.0", "--port", "0"], {
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /127\.0\.0\.1/);
  });

  it("serves one Haru mouth and cuts when the caller is in the frame", async () => {
    const child = spawn("python3", [PY, "--fake", "--host", "127.0.0.1", "--port", "0"], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ready\n${stderr}\n${buf}`)), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString();
        const match = buf.match(/voice-speech listening on 127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`exited ${code}\n${stderr}\n${buf}`));
      });
    });
    const url = `http://127.0.0.1:${port}`;
    try {
      process.env.VOICE_SPEECH_URL = url;
      const health = await speechHealth();
      assert.equal(health.host, "127.0.0.1");
      assert.equal(health.port, port);
      assert.equal(health.ready, true);
      assert.equal(health.model, "higurashi-ai/Haru-4B");
      assert.equal(health.license, "Apache-2.0");
      assert.equal(health.runtime, "haru_mlx");
      assert.equal(health.voice, "reference");
      assert.equal(health.speaker, "dan");
      assert.equal(health.speakerModel, "orpheus-3b-0.1-ft");
      assert.equal(health.sampleRate, 24000);
      assert.equal(health.frameSamples, 3200);
      assert.equal(health.fake, true);
      assert.equal(health.parakeet, undefined);
      assert.equal(health.kokoro, undefined);

      const opened = await fetch(`${url}/mouth/open`, {
        method: "POST",
        headers: { "Content-Length": "0" },
      });
      assert.equal(opened.status, 200);

      const odd = await fetch(`${url}/mouth/step`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Sample-Rate": "16000" },
        body: Buffer.from([0, 1, 2]),
      });
      assert.equal(odd.status, 400);

      const heard = await stepMouth(loud16(), { sampleRate: 16000 });
      assert.equal(heard.length, 1);
      assert.equal(heard[0].speaking, false);

      const spoke = await stepMouth(Buffer.alloc(2134 * 2), { sampleRate: 16000 });
      assert.equal(spoke[0].text, "from-haru");
      assert.equal(spoke[0].speaking, true);
      assert.equal(spoke[0].sampleRate, 24000);
      assert.equal(spoke[0].pcm.length, 6400);

      const cut = await stepMouth(loud16(), { sampleRate: 16000 });
      assert.equal(cut[0].cut, true);
      assert.equal(cut[0].yielded, true);
      assert.equal(cut[0].speaking, false);
      assert.equal(cut[0].pcm.length, 0);

      const spoken = await fetch(`${url}/speak`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello there" }),
      });
      assert.equal(spoken.status, 200);
      const spokenBody = await spoken.json();
      assert.equal(spokenBody.ok, true);
      assert.ok(spokenBody.audio);
      const transcribe = await fetch(`${url}/transcribe`, { method: "POST" });
      assert.equal(transcribe.status, 404);
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.on("exit", () => resolve()));
    }
  });

  it("stays quiet when the weights are absent", async () => {
    const empty = mkdtempSync(join(tmpdir(), "yl-voice-missing-"));
    const child = spawn("python3", [PY, "--host", "127.0.0.1", "--port", "0"], {
      cwd: REPO,
      env: { ...process.env, VOICE_MODELS_DIR: empty, HF_HUB_OFFLINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ready\n${buf}`)), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString();
        const match = buf.match(/voice-speech listening on 127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`exited ${code}\n${buf}`));
      });
    });
    try {
      process.env.VOICE_SPEECH_URL = `http://127.0.0.1:${port}`;
      let health;
      for (let i = 0; i < 40; i += 1) {
        health = await speechHealth();
        if (!health.loading) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(health.loading, false);
      assert.equal(health.ready, false);
      assert.equal(health.model, "higurashi-ai/Haru-4B");
      const denied = await fetch(`http://127.0.0.1:${port}/mouth/step`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Sample-Rate": "16000",
          "Content-Length": String(loud16().length),
        },
        body: loud16(),
      });
      const body = await denied.json();
      assert.equal(denied.status, 503);
      assert.equal(body.error, "haru-not-loaded");
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.on("exit", () => resolve()));
    }
  });

  it("checks resample and the reference clip without loading the model", () => {
    const result = spawnSync(
      "python3",
      [
        "-c",
        `
import importlib.util, io, wave
spec = importlib.util.spec_from_file_location("speech", ${JSON.stringify(PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.MODEL_REPO == "higurashi-ai/Haru-4B"
assert mod.MODEL_LICENSE == "Apache-2.0"
assert mod.FRAME_SAMPLES == 3200
assert mod.SAMPLE_RATE == 24000
quiet = [0.0] * 100
assert mod.pcm_rms(quiet) == 0
loud = [0.5] * 10
assert mod.pcm_rms(loud) > 0.2
same = mod.resample([0.0, 1.0, 0.0, -1.0], 24000, 24000)
assert same == [0.0, 1.0, 0.0, -1.0]
up = mod.resample([0.0, 1.0], 16000, 24000)
assert len(up) == 3
pcm = mod.floats_to_s16le([0.0, 1.0, -1.0])
back = mod.s16le_to_floats(pcm)
assert back[0] == 0
assert back[1] > 0.99
assert back[2] < -0.99
try:
    mod.s16le_to_floats(b"\\x00")
    raise SystemExit("odd pcm should fail")
except mod.SpeechError as exc:
    assert exc.code == "odd-pcm"
buf = io.BytesIO()
with wave.open(buf, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(24000)
    w.writeframes(b"\\x00\\x10" * 24000 * 4)
path_ok = ${JSON.stringify(join(tmpdir(), "yl-haru-voice-ok.wav"))}
open(path_ok, "wb").write(buf.getvalue())
assert mod.reference_ok(__import__("pathlib").Path(path_ok)) is True
short = io.BytesIO()
with wave.open(short, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(24000)
    w.writeframes(b"\\x00\\x00" * 100)
path_short = ${JSON.stringify(join(tmpdir(), "yl-haru-voice-short.wav"))}
open(path_short, "wb").write(short.getvalue())
assert mod.reference_ok(__import__("pathlib").Path(path_short)) is False
frame = mod.pack_frame(3, [0.2] * 3200, "hi", True, False, False)
assert frame["sampleRate"] == 24000
assert frame["text"] == "hi"
assert frame["speaking"] is True
assert len(frame["audio"]) > 10
silent = mod.pack_frame(4, [0.0] * 3200, "", False, True, True)
assert silent["audio"] == ""
assert silent["cut"] is True
assert mod.ORPHEUS_VOICE == "dan"
assert mod.ORPHEUS_MODEL == "orpheus-3b-0.1-ft"
assert mod.orpheus_prompt("Hello.") == "<|audio|>dan: Hello.<|eot_id|>"
assert mod.orpheus_chunks("You have physics at ten.") == ["You have physics at ten."]
raw = []
for index, code in enumerate([100] * 7):
    raw.append(str(code + 10 + (index % 7) * 4096))
blob = "".join("<custom_token_%s>" % item for item in raw)
assert mod.orpheus_codes(blob) == [100] * 7
print("ok")
`,
      ],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /ok/);
  });
});

describe("download-voice-models.py", () => {
  it("does not download off the Mac Studio", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "yl-voice-")), "should-not-exist");
    // Runs the real script with a made-up computer name. The None blocks the download library.
    const runOn = (name, ...args) =>
      spawnSync(
        "python3",
        [
          "-c",
          `
import runpy, socket, subprocess, sys
name, *sys.argv = sys.argv[1:]
sys.platform = "darwin"
sys.modules["huggingface_hub"] = None
socket.gethostname = lambda: name.replace(" ", "-") + ".local"
subprocess.check_output = lambda *args, **kwargs: name + "\\n"
runpy.run_path(sys.argv[0], run_name="__main__")
`,
          name,
          DOWNLOAD,
          ...args,
        ],
        { encoding: "utf8", env: { ...process.env, VOICE_MODELS_DIR: dir } }
      );
    for (const args of [["--check"], []]) {
      const off = runOn("MacBook Pro", ...args);
      assert.equal(off.status, 0, off.stderr || off.stdout);
      assert.match(off.stdout, /download=no/);
      assert.match(off.stdout, /reason=not-mac-studio/);
      assert.match(off.stdout, /python3 server\/download-voice-models.py/);
    }
    const studio = runOn("Mac Studio", "--check");
    assert.equal(studio.status, 0, studio.stderr || studio.stdout);
    assert.match(studio.stdout, /download=yes/);
    assert.equal(existsSync(dir), false);

    const probe = spawnSync(
      "python3",
      [
        "-c",
        `
import importlib.util, os
from pathlib import Path
spec = importlib.util.spec_from_file_location("dl", ${JSON.stringify(DOWNLOAD)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.is_mac_studio(platform="linux", hostname="x", computer_name="") is False
assert mod.is_mac_studio(platform="darwin", hostname="Yan-Mac-Studio.local", computer_name="") is True
assert mod.is_mac_studio(platform="darwin", hostname="MacBook-Pro", computer_name="MacBook Pro") is False
assert mod.is_mac_studio(platform="darwin", hostname="foo", computer_name="Mac Studio") is True
import tempfile
root = Path(tempfile.mkdtemp(prefix="yl-voice-ready-"))
assert mod.weights_ready(root) is False
haru = root / "haru"
haru.mkdir(parents=True)
for name in ("config.json", "tokenizer.json"):
    (haru / name).write_text("{}", encoding="utf-8")
model = haru / "model.safetensors"
model.touch()
os.truncate(model, 5_000_000_001)
assert mod.weights_ready(root) is True
os.truncate(model, 1000)
assert mod.weights_ready(root) is False
os.environ.pop("VOICE_MODELS_DIR", None)
default = str(mod.weights_dir())
assert default.endswith("/Library/Application Support/yanylevin/voice-models")
print("ok")
`,
      ],
      { encoding: "utf8", env: { ...process.env, VOICE_MODELS_DIR: dir } }
    );
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    assert.match(probe.stdout, /ok/);
    const py = readFileSync(PY, "utf8");
    assert.match(py, /higurashi-ai\/Haru-4B/);
    assert.match(py, /https:\/\/huggingface\.co\/higurashi-ai\/Haru-4B/);
    assert.match(py, /Apache-2\.0/);
    assert.match(py, /haru_mlx/);
    assert.match(py, /python3 server\/download-voice-models\.py/);
    assert.match(py, /DEFAULT_PORT = 3016/);
    assert.match(py, /ORPHEUS_VOICE = "dan"/);
    assert.match(py, /orpheus-3b-0\.1-ft/);
    assert.doesNotMatch(py, /Say these words, then stop/);
    assert.doesNotMatch(py, /kokoro|parakeet|af_heart|AVSpeech/i);
    const client = readFileSync(join(REPO, "server", "voice-speech-client.js"), "utf8");
    assert.doesNotMatch(client, /kokoro|parakeet|af_heart|AVSpeech/i);
  });
});
