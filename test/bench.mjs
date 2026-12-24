// What the focused tests share: a fake HubDeck, the fake phone and daemon (mock-kdeconnect.py) and
// the plugin between them, one set for each bench(). Each test file runs on a session bus of its
// own (test/run.mjs sees to that), and in it one bench at a time.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
export const root = join(here, "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `what`: a text, or a function that gives it once the wait is over, to say how things are by then. */
export async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

/**
 * Starts the plugin between its fakes. `env`: more environment for it; `bin`: stand-in programs
 * ({ name: shell script }) found before those in test/bin; `state`: a folder whose remembered
 * files it starts with; `daemon: false`: KDE Connect is not running; `before(b)`: called when the
 * daemon is up and the plugin not yet, to put things on the phone; `hubdeck(message, b)`: hears
 * each message the plugin sends. b.active is what getState is answered with; null: no answer.
 */
export async function bench({ env = {}, bin = {}, state, daemon = true, before, hubdeck } = {}) {
  const b = { dir: state ?? mkdtempSync(join(tmpdir(), "kdc-")), titles: {}, states: {}, images: {}, sent: [], logs: [], switched: [], feedback: [], opened: [], errors: "", exits: [], phoneSaid: "", active: { active: "p-main", home: "p-main", profiles: [{ id: "p-main", name: "Main" }] } };
  const binDir = join(b.dir, "bin");
  mkdirSync(binDir, { recursive: true });
  for (const [name, script] of Object.entries(bin)) {
    writeFileSync(join(binDir, name), script);
    chmodSync(join(binDir, name), 0o755);
  }

  // the phone and its daemon
  b.startDaemon = async () => {
    b.phoneSaid = "";
    b.mock = spawn("python3", ["-I", join(here, "mock-kdeconnect.py")], { stdio: ["pipe", "pipe", "inherit"] });
    b.mock.stdout.on("data", (d) => (b.phoneSaid += d));
    b.mock.stdin.on("error", () => {});
    await until(() => b.phoneSaid.includes("READY"), "the mock daemon");
  };
  b.stopDaemon = () => new Promise((r) => (b.mock.once("exit", r), b.mock.kill()));
  b.phone = (line) => b.mock.stdin.write(line + "\n");
  /** The methods the plugin called on the phone so far: ["dismiss 3", ...]; `only`: those that start with it. */
  b.calls = (only = "") => [...b.phoneSaid.matchAll(/^CALL (.*)$/gm)].map((m) => m[1]).filter((c) => c.startsWith(only));
  if (daemon) await b.startDaemon();
  await before?.(b);

  // HubDeck
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      b.sent.push({ ...m, at: Date.now(), raw: String(raw) });
      if (m.event === "register") b.socket = ws;
      if (m.event === "setTitle") b.titles[m.context] = m.title;
      if (m.event === "setState") b.states[m.context] = m.state;
      if (m.event === "setImage") b.images[m.context] = m.image === null ? null : Buffer.from(m.image.split(",")[1], "base64").toString();
      if (m.event === "log") b.logs.push(m.message);
      if (m.event === "getState" && b.active) ws.send(JSON.stringify({ event: "state", state: b.active }));
      if (m.event === "switchProfile") b.switched.push(m.profile);
      if (m.event === "showFeedback") b.feedback.push(m);
      if (m.event === "openUrl") b.opened.push(m.url);
      hubdeck?.(m, b);
    });
  });
  b.startPlugin = async () => {
    b.socket = null;
    b.plugin = spawn(process.execPath, [join(root, "plugin.js")], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: b.dir, PATH: `${binDir}:${join(here, "bin")}:${process.env.PATH}`, KDC_STATE_DIR: b.dir, FAKE_WPCTL_STATE: join(b.dir, "volume"), FAKE_CLI_LOG: join(b.dir, "cli.log"), FAKE_LOGINCTL_LOG: join(b.dir, "loginctl.log"), KDC_SCROLL_DEVICE: join(b.dir, "scroll.bin"), KDC_GEOCODING_URL: "http://127.0.0.1:9/search", KDC_FORECAST_URL: "http://127.0.0.1:9/forecast", HUBDECK_PORT: String(wss.address().port), HUBDECK_PLUGIN: "io.github.catjak.kdeconnect", HUBDECK_TOKEN: "secret", ...env },
    });
    for (const out of [b.plugin.stdout, b.plugin.stderr]) out.on("data", (d) => (b.errors += d));
    b.plugin.on("exit", (code, signal) => b.exits.push(code ?? signal));
    await until(() => b.socket, () => `the plugin to register; it said: ${b.errors}`);
  };
  await b.startPlugin();

  /** What HubDeck sends. */
  b.tell = (message) => b.socket.send(typeof message === "string" ? message : JSON.stringify(message));
  const controls = {};
  /** Puts an action on a control, or gives it new settings. */
  b.put = (context, action, settings = {}) => {
    controls[context] = { action, context, settings };
    b.tell({ event: "willAppear", ...controls[context] });
  };
  b.event = (event, context, more = {}) => b.tell({ event, ...controls[context], ...more });
  b.press = (context) => (b.event("keyDown", context), b.event("keyUp", context));
  b.turn = (context, ticks) => b.event("dialRotate", context, { ticks });
  b.gone = (context) => b.event("willDisappear", context);

  /** The words in the picture a control shows, in the order they are drawn, " / " between them. */
  b.words = (context) => (b.images[context]?.match(/<text[^>]*>[^<]*</g) ?? []).map((t) => t.slice(t.indexOf(">") + 1, -1).trim()).filter(Boolean).map((t) => t.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e])).join(" / ");
  b.title = (context, want, ms) => until(() => b.titles[context] === want, () => `${context} to read ${JSON.stringify(want)}; it reads ${JSON.stringify(b.titles[context])}`, ms);
  b.shows = (context, want, ms) => until(() => b.words(context).includes(want), () => `${context} to show ${JSON.stringify(want)}; it shows ${JSON.stringify(b.words(context))}`, ms);
  b.called = (text, ms) => until(() => b.calls(text).length, () => `the phone to get "${text}"; it got ${JSON.stringify(b.calls())}`, ms);
  /** A file the plugin or a stand-in program wrote in the bench's folder, or "". */
  b.read = (name) => (existsSync(join(b.dir, name)) ? readFileSync(join(b.dir, name), "utf8") : "");
  b.end = async () => {
    b.plugin.kill("SIGKILL");
    b.mock?.kill();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => wss.close(r));
  };
  return b;
}

const steps = [];
/** One test. `options`: bench()'s. It gets the bench; the bench ends with it. */
export function test(name, options, body) {
  steps.push([name, options, body]);
}
/** Runs the file's tests one after the other and ends with 1 when one failed. `node file.mjs words` runs those whose name has the words. */
export async function run() {
  const only = process.argv.slice(2).join(" ").toLowerCase();
  const chosen = steps.filter(([name]) => name.toLowerCase().includes(only));
  let failed = 0;
  for (const [name, options, body] of chosen) {
    let b = null;
    try {
      b = await bench(options);
      await body(b);
      console.log(`ok - ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAILED - ${name}\n    ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n    ")}`);
      if (b?.logs.length) console.log(`    the plugin's log:\n      ${b.logs.slice(-8).join("\n      ")}`);
      if (b?.errors.trim()) console.log(`    it also said:\n      ${b.errors.trim().split("\n").slice(-8).join("\n      ")}`);
    } finally {
      await b?.end();
    }
  }
  console.log(failed ? `\n${failed} of ${chosen.length} FAILED` : `\nall ${chosen.length} passed`);
  process.exit(failed || !chosen.length ? 1 : 0);
}
