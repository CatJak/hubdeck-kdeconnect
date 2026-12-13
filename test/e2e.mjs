// End-to-end test: the plugin against a fake HubDeck (a WebSocket server) and a fake KDE Connect
// daemon (test/mock-kdeconnect.py) on a private session bus. Run with `npm test`.

import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const scratch = mkdtempSync(join(tmpdir(), "kdc-"));
const cliLog = join(scratch, "cli.log");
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

// ---- a fake Open-Meteo ----
const weatherAsked = { search: 0, lastForecast: "" };
const weatherServer = createServer((req, res) => {
  if (req.url.startsWith("/search")) weatherAsked.search++;
  else weatherAsked.lastForecast = req.url;
  const name = new URL(req.url, "http://x").searchParams.get("name");
  const places = {
    Warsaw: [{ name: "Warsaw", admin1: "Masovia", country: "Poland", country_code: "PL", latitude: 52.23, longitude: 21.01 }],
    Springfield: [
      { name: "Springfield", admin1: "Missouri", country: "United States", country_code: "US", latitude: 37.2, longitude: -93.3 },
      { name: "Springfield", admin1: "Illinois", country: "United States", country_code: "US", latitude: 39.8, longitude: -89.64 },
    ],
  };
  const body = req.url.startsWith("/search")
    ? { results: places[name] ?? [] }
    : { current: { temperature_2m: 21.4, weather_code: 2, is_day: 1 }, daily: { temperature_2m_max: [24.2], temperature_2m_min: [12.1] } };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
});
await new Promise((r) => weatherServer.listen(0, "127.0.0.1", r));
const weatherBase = `http://127.0.0.1:${weatherServer.address().port}`;

// ---- the fake HubDeck ----
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.once("listening", r));
const port = wss.address().port;
const titles = {};
const switched = [];
const feedback = [];
const images = {};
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
    if (m.event === "setImage") images[m.context] = Buffer.from(m.image.split(",")[1], "base64").toString();
    if (m.event === "setState") {
      states[m.context] = m.state;
      (seenStates[m.context] ??= new Set()).add(m.state);
    }
    if (m.event === "log") console.log("  plugin log:", m.message);
    if (m.event === "getState") ws.send(JSON.stringify({ event: "state", state: { active: "p-main", profiles: [{ id: "p-main", name: "Main" }] } }));
    if (m.event === "switchProfile") switched.push(m.profile);
    if (m.event === "showFeedback") feedback.push(m);
  });
});

const plugin = spawn("node", [join(root, "plugin.js")], {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, PATH: `${join(here, "bin")}:${process.env.PATH}`, FAKE_CLI_LOG: cliLog, FAKE_LOGINCTL_LOG: join(scratch, "loginctl.log"), KDC_STATE_DIR: scratch, FAKE_WPCTL_STATE: join(scratch, "volume"), KDC_GEOCODING_URL: `${weatherBase}/search`, KDC_FORECAST_URL: `${weatherBase}/forecast`, HUBDECK_PORT: String(port), HUBDECK_PLUGIN: "io.github.catjak.kdeconnect", HUBDECK_TOKEN: "secret" },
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
  dial: ["dial", { place: "Warsaw", clock: "24" }],
  "keys.8": ["media", {}],
  "knobs.1": ["media", { turn: "volume" }],
  "keys.9": ["away", { delay: 1, profile: "Away" }],
  "h2/dial": ["dial", { face: "status", turn: "phonevolume", press: "playpause", apps: "messages", popup: 3 }],
};
const toHubDeck = (m) => socket.send(JSON.stringify(m));
for (const [context, [action, settings]] of Object.entries(keys)) toHubDeck({ event: "willAppear", action, context, settings });
const turn = (context, ticks) => toHubDeck({ event: "dialRotate", action: keys[context][0], context, settings: keys[context][1], ticks });
const shows = (context, what, ...words) =>
  until(() => words.every((w) => images[context]?.includes(w)), `${context} to show ${words.join(", ")} (${what}); it shows ${JSON.stringify((images[context] ?? "").match(/>[^<]+</g)?.map((s) => s.slice(1, -1)))}`);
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
  await step("dial: the clock face, with no label over it", async () => {
    phone("unnotify n3");
    const weekday = new Date().toLocaleDateString([], { weekday: "long" });
    await shows("dial", "start", weekday);
    assert.equal(titles["dial"], "");
  });
  await step("dial: the phone face shows battery and signal", async () => {
    await shows("h2/dial", "start", "Pixel", "12%", "LTE");
    phone("signal 5G 4");
    await shows("h2/dial", "signal changed", "5G");
  });
  await step("dial: a press goes to the next face, the weather", async () => {
    press("dial");
    await shows("dial", "weather", "21°", "Partly cloudy", "H 24°", "Warsaw, Poland");
  });
  await step("dial: a typed place can be narrowed by region or country", async () => {
    keys["knobs.2"] = ["dial", { face: "weather", place: "Springfield, Illinois" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "knobs.2", settings: keys["knobs.2"][1] });
    await shows("knobs.2", "the Illinois one", ">Springfield, Illinois<");
    assert.match(weatherAsked.lastForecast, /latitude=39.8&longitude=-89.64/);
  });
  await step("dial: a place that isn't found says how to narrow it", async () => {
    keys["knobs.3"] = ["dial", { face: "weather", place: "Springfield, France" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "knobs.3", settings: keys["knobs.3"][1] });
    await shows("knobs.3", "a hint", ">No place called<", "Springfield, France", "adding the country");
  });
  await step("dial: a place picked with HubDeck's city search needs no lookup", async () => {
    const before = weatherAsked.search;
    keys["knobs.0"] = ["dial", { face: "weather", place: "Kraków|50.0614|19.9366" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "knobs.0", settings: keys["knobs.0"][1] });
    await shows("knobs.0", "the picked place", "Kraków", "21°");
    assert.equal(weatherAsked.search, before, "no geocoding for a picked place");
    assert.match(weatherAsked.lastForecast, /latitude=50.0614&longitude=19.9366/);
  });
  await step("dial: turning changes the computer's volume", async () => {
    turn("dial", 3);
    await shows("dial", "volume ring", "Volume", ">46<");
  });
  await step("dial: a new message takes the screen", async () => {
    phone("notify m1 Messages Mum|Dinner on Sunday?");
    await shows("dial", "a message", "Messages", "Mum", "Dinner on Sunday?");
    await shows("h2/dial", "a message from an app it shows", "Mum");
  });
  await step("dial: a message from an app a dial leaves out doesn't take that dial", async () => {
    phone("notify m2 WhatsApp Ola|See you at 8");
    await shows("dial", "the second message", "Ola", "2 of 2");
    await sleep(300);
    assert.ok(images["h2/dial"].includes("Mum"), "h2/dial still shows Mum");
  });
  await step("dial: turning goes through the messages", async () => {
    turn("dial", -1);
    await shows("dial", "back to the first", "Mum", "1 of 2");
  });
  await step("dial: a press dismisses the message shown, on the phone too", async () => {
    press("dial");
    await called("dismiss m1");
    await shows("dial", "the one left", "Ola");
  });
  await step("dial: the phone clearing a message clears the dial", async () => {
    phone("unnotify m2");
    await shows("dial", "back to its face", "Warsaw, Poland");
  });
  await step("dial: after the pop-up time it goes back to its face, with a badge", async () => {
    phone("notify m3 Messages Bob|Hi");
    await shows("h2/dial", "the message", "Bob", "Hi");
    await shows("h2/dial", "its face again", "5G", "1 new");
  });
  await step("dial: with messages waiting, a press shows them", async () => {
    press("h2/dial");
    await shows("h2/dial", "the waiting message", "Bob");
  });
  await step("dial: turning sets the phone's media volume", async () => {
    await shows("h2/dial", "its face again", "5G");
    turn("h2/dial", 2);
    await called("phonevolume 60");
    await shows("h2/dial", "volume ring", "Phone volume", ">60<");
  });
  await step("dial: with nothing waiting, a press plays or pauses the computer's player", async () => {
    phone("unnotify m3");
    await shows("h2/dial", "no badge", "5G");
    await until(() => !images["h2/dial"].includes("new<"), "the badge to go");
    press("h2/dial");
    await called("PlayPause");
  });
  await step("media: nothing playing", () => title("keys.8", "Nothing\nplaying", "start"));
  await step("media: shows the song, on while it plays", async () => {
    phone("media 1 Midnight City|M83");
    await title("keys.8", "Midnight City\nM83", "playing");
    await until(() => states["keys.8"] === true, "the key to turn on");
    phone("media 0 Midnight City|M83");
    await until(() => states["keys.8"] === false, "the key to turn off when paused");
  });
  await step("media: a press plays or pauses on the phone", async () => {
    press("keys.8");
    await called("media PlayPause");
  });
  await step("media: turning a knob sets the phone's media volume", async () => {
    const before = feedback.length;
    turn("knobs.1", -2);
    await called("phonevolume 50");
    await until(() => feedback.length > before && feedback.at(-1).caption === "Phone volume" && feedback.at(-1).value === 0.5, "the volume ring");
  });
  await step("away mode: off until pressed", () => title("keys.9", "Away mode\noff", "start"));
  await step("away mode: the phone leaving switches profile and locks the screen", async () => {
    press("keys.9");
    await title("keys.9", "Away mode\non", "turned on");
    phone("reachable 0");
    await title("keys.9", "Away", "phone gone a while");
    await until(() => switched.includes("Away"), "the switch to the Away profile");
    await until(() => { try { return readFileSync(join(scratch, "loginctl.log"), "utf8").includes("lock-session"); } catch { return false; } }, "the screen lock");
    assert.ok(JSON.parse(readFileSync(join(scratch, "away.json"), "utf8")).gone, "remembered in away.json");
  });
  await step("away mode: the phone coming back switches back", async () => {
    phone("reachable 1");
    await title("keys.9", "Away mode\non", "back");
    await until(() => switched.at(-1) === "p-main", "the switch back to the profile from before");
  });
  await step("away mode: a short dropout doesn't count", async () => {
    const switches = switched.length;
    phone("reachable 0");
    await sleep(300);
    phone("reachable 1");
    await sleep(1500);
    assert.equal(switched.length, switches);
    assert.equal(titles["keys.9"], "Away mode\non");
  });
  await step("away mode: pressed again, it's off", async () => {
    press("keys.9");
    await title("keys.9", "Away mode\noff", "turned off");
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
  weatherServer.close();
  setTimeout(() => process.exit(), 200);
}
