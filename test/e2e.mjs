// End-to-end test: the plugin against a fake HubDeck (a WebSocket server) and a fake KDE Connect
// daemon (test/mock-kdeconnect.py) on a private session bus. Run with `npm test`.

import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cliLog = join(mkdtempSync(join(tmpdir(), "kdc-")), "cli.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the fake phone ----
const mock = spawn("python3", ["-I", join(here, "mock-kdeconnect.py")], { stdio: ["pipe", "pipe", "inherit"] });
let mockOut = "";
mock.stdout.on("data", (d) => (mockOut += d));
const phone = (line) => mock.stdin.write(line + "\n");
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
await until(() => mockOut.includes("READY"), "the mock daemon");

// ---- the fake HubDeck ----
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.once("listening", r));
const port = wss.address().port;
const titles = {};
const states = {};
const seenStates = {};
let socket;
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.event === "register") {
      socket = ws;
      assert.equal(m.token, "secret");
    }
    if (m.event === "setTitle") titles[m.context] = m.title;
    if (m.event === "setState") {
      states[m.context] = m.state;
      (seenStates[m.context] ??= new Set()).add(m.state);
    }
    if (m.event === "log") console.log("  plugin log:", m.message);
  });
});

const plugin = spawn("node", [join(root, "plugin.js")], {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, PATH: `${join(here, "bin")}:${process.env.PATH}`, FAKE_CLI_LOG: cliLog, HUBDECK_PORT: String(port), HUBDECK_PLUGIN: "io.github.catjak.kdeconnect", HUBDECK_TOKEN: "secret" },
});
await until(() => socket, "the plugin to register");

const keys = {
  "keys.0": ["ring", {}],
  "keys.1": ["battery", { low: 20 }],
  "keys.2": ["calls", {}],
  "keys.3": ["clipboard", {}],
  "keys.4": ["notifications", {}],
  "keys.5": ["notifications", { app: "messages" }],
  "keys.6": ["sms", { to: "+15551234", message: "On my way" }],
  "keys.7": ["battery", { phone: "Nokia" }],
};
const toHubDeck = (m) => socket.send(JSON.stringify(m));
for (const [context, [action, settings]] of Object.entries(keys)) toHubDeck({ event: "willAppear", action, context, settings });
const press = (context) => toHubDeck({ event: "keyDown", action: keys[context][0], context, settings: keys[context][1] });
const title = (context, want, what) => until(() => titles[context] === want, `${context} to read ${JSON.stringify(want)} (${what}); it reads ${JSON.stringify(titles[context])}`);
const called = (text) => until(() => mockOut.includes(`CALL ${text}`), `the daemon to get "${text}"`);

let passed = 0;
async function step(name, body) {
  await body();
  passed++;
  console.log(`ok - ${name}`);
}

try {
  await step("battery shows the charge", () => title("keys.1", "80%", "start"));
  await step("a phone that isn't connected shows offline", () => title("keys.7", "Phone\noffline", "start"));
  await step("charging shows, and a low battery is not a warning while charging", async () => {
    phone("battery 12 1");
    await title("keys.1", "12%\nCharging", "charging");
    assert.equal(states["keys.1"], false);
  });
  await step("low battery turns the key on", async () => {
    phone("battery 12 0");
    await title("keys.1", "12%", "unplugged");
    await until(() => states["keys.1"] === true, "the warning");
  });
  await step("an incoming call flashes with the caller", async () => {
    phone("ring Mum");
    await title("keys.2", "Calling\nMum", "ringing");
    seenStates["keys.2"] = new Set();
    await until(() => seenStates["keys.2"].has(true) && seenStates["keys.2"].has(false), "the key to flash", 2000);
  });
  await step("an answered call stops the flashing", async () => {
    phone("answered");
    await title("keys.2", null, "answered");
    await until(() => states["keys.2"] === false, "the key to go off");
  });
  await step("a missed call stays until pressed", async () => {
    phone("ring Bob");
    await title("keys.2", "Calling\nBob", "ringing");
    phone("missed Bob");
    await title("keys.2", "Missed\nBob", "missed");
    assert.equal(states["keys.2"], true);
    press("keys.2");
    await title("keys.2", null, "pressed");
  });
  await step("ring my phone", async () => {
    press("keys.0");
    await called("ring");
    await title("keys.0", "Ringing…", "pressed");
    await title("keys.0", null, "after the notice");
  });
  await step("send the clipboard", async () => {
    press("keys.3");
    await called("sendClipboard");
    await title("keys.3", "Sent", "pressed");
  });
  await step("notifications: count, newest, and an app filter", async () => {
    phone("notify n1 WhatsApp Hi there");
    phone("notify n2 Messages Bob");
    await title("keys.4", "2\nMessages: Bob", "two notes");
    await title("keys.5", "1\nBob", "filtered to Messages");
  });
  await step("pressing dismisses the newest notification", async () => {
    press("keys.4");
    await called("dismiss n2");
    await title("keys.4", "1\nWhatsApp: Hi there", "after dismissing");
    await title("keys.5", "No messages\nnotifications", "no Messages left");
  });
  await step("a notification removed on the phone goes away", async () => {
    phone("unnotify n1");
    await title("keys.4", "No\nnotifications", "none left");
  });
  await step("pressing with nothing to dismiss says so", async () => {
    press("keys.4");
    await title("keys.4", "Nothing to\ndismiss", "pressed");
  });
  await step("a notification the phone won't let go of says so", async () => {
    phone("sticky n3 Maps Navigating");
    await title("keys.4", "1\nMaps: Navigating", "an ongoing note");
    press("keys.4");
    await title("keys.4", "Can't dismiss\nthis one", "pressed");
  });
  await step("a quick text needs a second press, then sends", async () => {
    press("keys.6");
    await title("keys.6", "Press again\nto send", "armed");
    assert.throws(() => readFileSync(cliLog), "nothing sent yet");
    press("keys.6");
    await title("keys.6", "Text sent", "sent");
    assert.deepEqual(readFileSync(cliLog, "utf8").trim().split("\n"), ["--device", "phone1", "--send-sms", "On my way", "--destination", "+15551234"]);
  });
  await step("an armed quick text disarms after 3 seconds", async () => {
    await sleep(2100); // the "Text sent" notice
    press("keys.6");
    await title("keys.6", "Press again\nto send", "armed");
    await title("keys.6", null, "disarmed");
  });
  await step("the phone going away shows offline", async () => {
    phone("reachable 0");
    await title("keys.1", "Phone\noffline", "disconnected");
    press("keys.0");
    await title("keys.0", "No phone\nconnected", "pressed while offline");
  });
  await step("the phone coming back shows the battery again", async () => {
    phone("reachable 1");
    await title("keys.1", "12%", "reconnected");
  });
  await step("KDE Connect restarting is noticed at once", async () => {
    mock.kill();
    await title("keys.1", "Phone\noffline", "daemon gone");
  });
  console.log(`\nall ${passed} passed`);
} catch (e) {
  console.error(`\nnot ok - after ${passed} passed: ${e.message}`);
  process.exitCode = 1;
} finally {
  plugin.kill();
  mock.kill();
  wss.close();
  setTimeout(() => process.exit(), 200);
}
