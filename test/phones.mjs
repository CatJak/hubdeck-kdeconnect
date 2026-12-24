// The phones: which one is meant, how they are looked up, KDE Connect stopping and hanging, away
// mode, the remembered files, the weather's age and the clock's time zone.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, sleep, test, until } from "./bench.mjs";

// A bus of its own that can start KDE Connect, as on a real computer: whoever makes it do that
// leaves a mark (and gets an error, for nothing is really started).
const scratch = mkdtempSync(join(tmpdir(), "kdc-phones-"));
const STARTED = join(scratch, "started");
mkdirSync(join(scratch, "dbus-1", "services"), { recursive: true });
writeFileSync(join(scratch, "dbus-1", "services", "org.kde.kdeconnect.service"), `[D-BUS Service]\nName=org.kde.kdeconnect\nExec=/bin/sh -c "echo started >> ${STARTED}; exit 1"\n`);
const bus = spawn("dbus-daemon", ["--session", "--nofork", "--print-address"], { env: { ...process.env, XDG_DATA_DIRS: `${scratch}:/usr/local/share:/usr/share` }, stdio: ["ignore", "pipe", "ignore"] });
process.on("exit", () => (bus.kill(), rmSync(scratch, { recursive: true, force: true })));
process.env.DBUS_SESSION_BUS_ADDRESS = await new Promise((r) => bus.stdout.once("data", (d) => r(String(d).trim())));

/** The plugin's clock can be moved: the plugin reads by how much (ms) in a file. */
let ahead = 0;
const AHEAD = join(scratch, "ahead");
function clock(at) {
  ahead = at - Date.now();
  writeFileSync(AHEAD, String(ahead));
}
const later = (ms) => clock(Date.now() + ahead + ms);
const ZONE = join(scratch, "zone");
writeFileSync(ZONE, "UTC");
const MOVED = join(scratch, "moved.cjs");
writeFileSync(
  MOVED,
  `const { readFileSync } = require("node:fs");
  const Real = Date;
  let ahead = 0;
  const look = () => { try { ahead = Number(readFileSync(${JSON.stringify(AHEAD)}, "utf8")); } catch {} };
  look();
  setInterval(look, 20).unref();
  globalThis.Date = class extends Real {
    constructor(...of) { if (of.length) super(...of); else super(Real.now() + ahead); }
    static now() { return Real.now() + ahead; }
  };
  // the computer's time zone, which a test can't change, is what a file says; Node reads it once, and again when TZ is deleted
  const fs = require("node:fs");
  const zone = () => readFileSync(${JSON.stringify(ZONE)}, "utf8");
  const [realpath, env] = [fs.realpathSync, process.env];
  fs.realpathSync = (file, ...more) => (file === "/etc/localtime" ? "/usr/share/zoneinfo/" + zone() : realpath(file, ...more));
  process.env = new Proxy(env, {
    get: (_, name) => (name === "TZ" ? undefined : env[name]),
    deleteProperty: (_, name) => (name === "TZ" ? (env.TZ = zone()) : delete env[name]) || true,
  });
`,
);

/**
 * busctl, with a list of what it was asked in busctl.log. A file `fail` with some words in it
 * makes each call that has these words fail; one named `hold` lets it have its answer, but tells
 * it only once the file is gone.
 */
const busctl = `#!/bin/sh
echo "$$ $*" >> "$HOME/busctl.log"
PATH=\${PATH#*:}
has() { words=$(cat "$HOME/$1" 2>/dev/null); [ "$words" ] || return 1; case "$*" in *"$words"*) return 0 ;; esac; return 1; }
if has fail "$@"; then echo "$$ was made to fail" >> "$HOME/busctl.log"; echo "Call failed: made to" >&2; exit 1; fi
has hold "$@" || exec busctl "$@"
answer=$(busctl "$@"); code=$?
echo "$$ has its answer" >> "$HOME/busctl.log"
while has hold "$@"; do sleep 0.02; done
echo "$answer"; echo "$$ told it" >> "$HOME/busctl.log"
exit $code
`;
/** The same, and every letter of more than a byte that the listener hears comes in two pieces. */
const torn = busctl.replace(
  "has() {",
  `case "$*" in *monitor*)
  busctl "$@" | python3 -Iuc '
import os, time
while b := os.read(0, 1):
    os.write(1, b)
    if b[0] > 127: time.sleep(0.03)
'
  exit ;;
esac
has() {`,
);
const asked = (b, words) => b.read("busctl.log").split("\n").filter((l) => l.includes(words));
const put = (b, name, text) => writeFileSync(join(b.dir, name), text);
const drop = (b, name) => rmSync(join(b.dir, name), { force: true });
/** Waits until what follows the plugin's start is over: its first look, and one more when it hears the bus. */
async function settled(b) {
  await until(() => asked(b, "deviceNames").length > 1, "the looks at the start");
  for (let before = ""; before !== (before = b.read("busctl.log")); ) await sleep(300);
}
/** The titles a key has shown since `from` (an index into b.sent), one after the other. */
const titles = (b, context, from = 0) => b.sent.slice(from).filter((m) => m.event === "setTitle" && m.context === context).map((m) => m.title);

// ---- which phone ----

const withLaptop = async (b) => {
  b.phone("laptop 1");
  await until(() => b.phoneSaid.includes("OK laptop 1"), "the laptop to be there");
};

test("a blank Phone setting means the phone, not a laptop whose id comes first", { before: withLaptop }, async (b) => {
  b.put("keys.1", "battery");
  b.put("keys.0", "ring");
  b.put("keys.2", "battery", { phone: "thinkpad" });
  await b.title("keys.1", "80%");
  b.press("keys.0");
  await b.called("ring");
  await b.title("keys.2", "Battery\nunknown"); // a name typed finds any device
});

test("away mode guards the phone, not a laptop that is connected too", { before: withLaptop }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  b.put("keys.9", "away", { delay: 1 });
  b.press("keys.9");
  await b.title("keys.9", "Away mode\non");
  b.phone("laptop 0");
  await sleep(1500);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  assert.equal(b.read("loginctl.log"), "");
  b.phone("leave");
  await b.title("keys.9", "Away");
});

test("away mode guards another device once its key's Phone setting says so", { before: withLaptop }, async (b) => {
  await awayOn(b, { delay: 1 });
  b.put("keys.9", "away", { delay: 1, phone: "Thinkpad" });
  await until(() => remembered(b).phoneId === "laptop0", "the other one to be guarded");
  b.phone("leave");
  await sleep(1500);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  b.phone("laptop 0");
  await b.title("keys.9", "Away");
});

test("a laptop alone is no phone: a blank setting says so, and only its name means it", { before: async (b) => (await withLaptop(b), b.phone("reachable 0")) }, async (b) => {
  b.put("keys.1", "battery");
  b.put("keys.2", "battery", { phone: "thinkpad" });
  b.put("keys.3", "away");
  await b.title("keys.2", "Battery\nunknown");
  assert.equal(b.titles["keys.1"], "Phone\noffline");
  b.press("keys.3");
  await b.title("keys.3", "No phone\nconnected");
  b.phone("reachable 1");
  await b.title("keys.1", "80%");
});

test("when what the devices are can't be read, the first one is taken, as ever", { before: async (b) => (await withLaptop(b), put(b, "fail", "device type")), bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "Battery\nunknown");
});

// ---- looking the phones up ----

test("a burst of signals leads to one look at a time, and few of them", { bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  b.put("keys.8", "media");
  await b.title("keys.1", "80%");
  await settled(b);
  const before = asked(b, "deviceNames").length;
  put(b, "hold", "deviceNames");
  b.phone("storm 30");
  await until(() => asked(b, "deviceNames").length > before, "a look", 5000);
  await sleep(400);
  assert.equal(asked(b, "deviceNames").length, before + 1, "no second look beside the first");
  drop(b, "hold");
  await until(() => asked(b, "deviceNames").length > before + 1, "one more look after it");
  await sleep(800);
  assert.equal(asked(b, "deviceNames").length, before + 2);
  const reads = asked(b, "mprisremote").length;
  b.phone("media 1 Song|Band");
  b.phone("mediaburst 40");
  b.phone("media 0 Another|Band");
  await b.title("keys.8", "Another\nBand");
  await sleep(500);
  const more = asked(b, "mprisremote").length - reads;
  assert.ok(more >= 1 && more <= 4, `the phone's media was read ${more} times for 42 signals`);
});

test("what a signal said is not overwritten by a read that began before it", { bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  b.put("dial", "dial", { face: "status" });
  await b.title("keys.1", "80%");
  await b.shows("dial", "LTE");
  await settled(b);
  for (const [what, signal, seen] of [["device.battery", "battery 42 1", () => b.titles["keys.1"] === "42%\nCharging"], ["device.connectivity_report", "signal 5G 4", () => b.words("dial").includes("5G")]]) {
    const before = asked(b, "has its answer").length;
    const told = asked(b, "told it").length;
    put(b, "hold", what);
    b.phone("storm 1");
    await until(() => asked(b, "has its answer").length > before, `a read of ${what}`);
    const from = b.sent.length;
    b.phone(signal);
    await until(seen, `the signal's value; the key reads ${b.titles["keys.1"]}`);
    drop(b, "hold");
    await until(() => asked(b, "told it").length > told, "the old answer");
    await sleep(300);
    assert.ok(seen(), `the old answer won: ${JSON.stringify(titles(b, "keys.1", from))}, ${b.words("dial")}`);
  }
});

// ---- KDE Connect stopping, hanging, coming back ----

test("KDE Connect stays quit when it was quit", { before: async () => rmSync(STARTED, { force: true }) }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  await b.stopDaemon();
  await b.title("keys.1", "Phone\noffline");
  await sleep(1500);
  assert.ok(!existsSync(STARTED), "nothing started it again");
  await b.startDaemon();
  await b.title("keys.1", "80%");
});

test("the plugin's start may start KDE Connect", { daemon: false, before: async () => rmSync(STARTED, { force: true }) }, async (b) => {
  await until(() => existsSync(STARTED), "KDE Connect to be started");
  b.put("keys.1", "battery");
  await b.title("keys.1", "Phone\noffline");
  await sleep(1500);
  assert.equal(readFileSync(STARTED, "utf8").trim().split("\n").length, 1, "once, not again and again");
});

test("a look that fails is tried again soon, and one alone does not say offline", { bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  b.put("keys.9", "away", { delay: 1 });
  await b.title("keys.1", "80%");
  b.press("keys.9");
  await b.title("keys.9", "Away mode\non");
  await settled(b);
  // one fails, and all that is asked of KDE Connect with it
  const from = b.sent.length;
  const before = asked(b, "deviceNames").length;
  put(b, "fail", "call org.kde.kdeconnect");
  b.phone("storm 1");
  await until(() => asked(b, "was made to fail").length, "a look that fails");
  await sleep(400);
  drop(b, "fail");
  await until(() => asked(b, "deviceNames").length > before + 1, "another one soon", 6000);
  await sleep(300);
  assert.deepEqual(titles(b, "keys.1", from), [], "the key did not blink");
  // several fail
  put(b, "fail", "deviceNames");
  b.phone("storm 1");
  await b.title("keys.1", "Phone\noffline", 8000);
  drop(b, "fail");
  await b.title("keys.1", "80%", 8000);
  assert.equal(b.read("loginctl.log"), "", "away mode did not take it for the phone leaving");
  assert.equal(b.titles["keys.9"], "Away mode\non");
});

// a program may take a quarter of the time the plugin gives it, 2 s instead of 8
const IMPATIENT = join(scratch, "impatient.cjs");
writeFileSync(IMPATIENT, 'const c = require("node:child_process"), real = c.execFile; c.execFile = (program, args, how, done) => real(program, args, { ...how, timeout: how.timeout / 4 }, done);\n');
test("KDE Connect hanging for some seconds changes nothing on the keys", { bin: { busctl }, env: { NODE_OPTIONS: `--require ${IMPATIENT}` } }, async (b) => {
  b.phone("notify 1 Messages Mum|Hello");
  b.put("keys.1", "battery");
  b.put("keys.4", "notifications");
  await b.title("keys.1", "80%");
  await b.title("keys.4", "1\nMessages: Mum");
  await settled(b);
  const from = b.sent.length;
  const before = asked(b, "deviceNames").length;
  b.mock.kill("SIGSTOP");
  try {
    process.kill(Number(asked(b, "monitor").at(-1).split(" ")[0])); // its restart is followed by a look
    await until(() => asked(b, "deviceNames").length > before, "a look");
    await sleep(2600); // no answer after 2 s: given up
  } finally {
    b.mock.kill("SIGCONT");
  }
  b.phone("battery 79 0");
  await b.title("keys.1", "79%");
  assert.deepEqual(titles(b, "keys.1", from), ["79%"]);
  assert.deepEqual(titles(b, "keys.4", from), []);
});

test("a message that could not be read in time is read again", { bin: { busctl }, env: { NODE_OPTIONS: `--require ${IMPATIENT}` } }, async (b) => {
  b.put("keys.4", "notifications");
  await b.title("keys.4", "No\nnotifications");
  await settled(b);
  put(b, "hold", "phone1/notifications/1 ");
  b.phone("notify 1 Messages Mum|Hello");
  await until(() => asked(b, "phone1/notifications/1 ").length, "it to be read");
  await sleep(2300); // no answer after 2 s: given up
  put(b, "hold", "");
  await b.title("keys.4", "1\nMessages: Mum", 6000);
});

test("the listener that ends is replaced at once, and what it missed is looked up", { bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  await settled(b);
  for (const charge of [33, 34]) {
    const listener = asked(b, "monitor").length;
    process.kill(Number(asked(b, "monitor").at(-1).split(" ")[0]));
    b.phone(`battery ${charge} 0`);
    await until(() => asked(b, "monitor").length > listener, "a new listener", 2500);
    await b.title("keys.1", `${charge}%`, 2500);
  }
});

test("letters of several bytes arrive whole, also when the listener's output is cut in them", { bin: { busctl: torn } }, async (b) => {
  b.put("keys.2", "calls");
  await settled(b);
  b.phone("ring Żółć");
  await until(() => b.titles["keys.2"]?.startsWith("Calling"), "the call");
  assert.equal(b.titles["keys.2"], "Calling\nŻółć");
});

// long waits in the plugin take a fortieth of their time (but not how long a program may take)
const HURRY = join(scratch, "hurry.cjs");
writeFileSync(HURRY, "const real = setTimeout; globalThis.setTimeout = (f, ms, ...more) => real(f, ms >= 5000 ? ms / 40 : ms, ...more);\n");
test("without busctl the log says so once, and it is found once it is there", { env: { PATH: join(scratch, "none"), NODE_OPTIONS: `--require ${HURRY}` } }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "Phone\noffline");
  await sleep(2500); // it has been tried again by now
  const said = b.logs.filter((l) => /busctl/.test(l));
  assert.equal(said.length, 1, JSON.stringify(said));
  mkdirSync(join(scratch, "none"), { recursive: true });
  writeFileSync(join(scratch, "none", "busctl"), `#!/bin/sh\nPATH=${process.env.PATH}\nexec busctl "$@"\n`, { mode: 0o755 });
  await b.title("keys.1", "80%", 6000);
});

// ---- away mode ----

/** Shows a profile on the deck: what getState says from then on, and its Away key, always in the same place. */
function show(b, id, settings, home = id) {
  b.active = { active: id, home, profiles: [{ id: "p-main", name: "Main" }, { id: "p-away", name: "Away" }, { id: "p-app", name: "An app's" }] };
  b.gone("keys.9");
  if (settings) b.put("keys.9", "away", settings);
}
const awayOn = async (b, settings) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  show(b, "p-main", settings);
  await b.title("keys.9", "Away mode\noff");
  b.press("keys.9");
  await b.title("keys.9", "Away mode\non");
  await until(() => remembered(b).key?.profile, "the plugin to know where the key is");
};
const switches = (b, want, ms) => until(() => b.switched.join() === want, () => `the switches ${want}; there were ${b.switched.join()}`, ms);
const locked = (b) => b.read("loginctl.log").includes("lock-session");
/** What away.json holds, or {} while it is not there. */
const remembered = (b) => JSON.parse(b.read("away.json") || "{}");

test("away mode follows the key that turned it on, not a blank one on the away profile", {}, async (b) => {
  await awayOn(b, { profile: "Away", delay: 1 });
  b.phone("leave");
  await switches(b, "Away");
  show(b, "p-away", {}); // the same place on that profile has an Away key with nothing filled in
  b.put("keys.3", "away", {}); // and there is another one
  await sleep(300);
  b.phone("return");
  await switches(b, "Away,p-main");
  await b.title("keys.9", "Away mode\non");
  // its own key's settings still count when they are changed
  show(b, "p-main", { profile: "Away", delay: 1 });
  b.put("keys.9", "away", { profile: "Elsewhere", delay: 1 });
  await until(() => remembered(b).settings?.profile === "Elsewhere", "the new settings to be remembered");
  b.phone("leave");
  await switches(b, "Away,p-main,Elsewhere");
});

const older = mkdtempSync(join(scratch, "older-"));
writeFileSync(join(older, "away.json"), JSON.stringify({ on: true, settings: { profile: "Away", delay: 1 }, phoneId: "phone1", gone: false, before: null }));
test("away mode turned on with an older version finds its key again", { state: older }, async (b) => {
  show(b, "p-main", { profile: "Away", delay: 1 });
  await until(() => remembered(b).key?.profile === "p-main", "the key to be noted");
  b.put("keys.9", "away", { profile: "Elsewhere", delay: 1 });
  await until(() => remembered(b).settings.profile === "Elsewhere", "the new settings to be remembered");
});

test("away mode goes back to the profile the user had picked, not to an app's", {}, async (b) => {
  await awayOn(b, { profile: "Away", delay: 1 });
  show(b, "p-app", null, "p-main");
  b.phone("leave");
  await switches(b, "Away");
  b.phone("return");
  await switches(b, "Away,p-main");
});

test("KDE Connect stopping while the phone is out of reach is not taken for its leaving", {}, async (b) => {
  await awayOn(b, { delay: 1 });
  b.phone("leave");
  await until(() => b.phoneSaid.includes("OK leave"), "the phone to leave");
  await sleep(300);
  await b.stopDaemon();
  await sleep(1500);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  assert.ok(!locked(b));
  await b.startDaemon();
  await sleep(1500);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  assert.ok(!locked(b));
});

test("after KDE Connect or HubDeck starts, away mode waits until the phone was there once", {}, async (b) => {
  const quiet = async (when) => {
    await sleep(1800); // more than the delay and a look
    assert.equal(b.titles["keys.9"], "Away mode\non", when);
    assert.ok(!locked(b), `${when}: the screen is not locked`);
  };
  await awayOn(b, { profile: "Away", delay: 1 });
  // KDE Connect restarts, and the phone is slow to connect again
  await b.stopDaemon();
  await b.startDaemon();
  b.phone("reachable 0");
  await b.title("keys.1", "Phone\noffline");
  await quiet("KDE Connect restarted");
  b.phone("reachable 1");
  await b.title("keys.1", "80%");
  // so does HubDeck, with the phone out of reach
  b.plugin.kill("SIGKILL");
  await until(() => b.exits.length, "the plugin's end");
  b.phone("reachable 0");
  await b.startPlugin();
  show(b, "p-main", { profile: "Away", delay: 1 });
  b.put("keys.1", "battery");
  await b.title("keys.1", "Phone\noffline");
  await quiet("HubDeck restarted");
  // once it was there, its leaving counts as ever
  b.phone("reachable 1");
  await b.title("keys.1", "80%");
  b.phone("reachable 0");
  await switches(b, "Away");
  await until(() => locked(b), "the screen to be locked");
  b.phone("reachable 1");
  await switches(b, "Away,p-main");
});

test("away mode returns also when the phone came back while HubDeck was closed", {}, async (b) => {
  await awayOn(b, { profile: "Away", delay: 1 });
  b.phone("leave");
  await switches(b, "Away");
  await until(() => remembered(b).before, "the way back to be remembered");
  b.plugin.kill("SIGKILL");
  await until(() => b.exits.length, "the plugin's end");
  await b.startPlugin(); // the phone is still away
  await sleep(1500);
  await switches(b, "Away");
  b.plugin.kill("SIGKILL");
  await until(() => b.exits.length > 1, "the plugin's end");
  b.phone("return");
  await until(() => b.phoneSaid.includes("OK return"), "the phone to be back");
  await b.startPlugin();
  await switches(b, "Away,p-main");
  await until(() => remembered(b).gone === false, "the return to be remembered");
});

test("the screen is locked at once, and the way back known, when HubDeck does not say where it is", {}, async (b) => {
  await awayOn(b, { profile: "Away", delay: 1 });
  b.active = null;
  b.phone("leave");
  await b.title("keys.9", "Away");
  await until(() => locked(b), "the lock", 1000);
  await switches(b, "Away");
  b.phone("return");
  await switches(b, "Away,p-main");
});

test("a phone back before HubDeck has said where it is leaves the deck as it is", {}, async (b) => {
  await awayOn(b, { profile: "Away", delay: 1 });
  b.active = null;
  const from = b.sent.length;
  b.phone("leave");
  await until(() => b.sent.slice(from).some((m) => m.event === "getState"), "the question where HubDeck is");
  b.phone("return");
  await sleep(2600);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  assert.deepEqual(b.switched, []);
  assert.equal(remembered(b).gone, false);
});

// ---- the weather ----

/** A stand-in for Open-Meteo: how it answers can be changed, and the forecasts asked for are counted. */
const weather = { asked: 0, down: false, zone: 0 };
/** The time in a place that is `zone` seconds ahead of UTC, as Open-Meteo writes it: "2026-12-13T14:15". */
const there = (at) => new Date(at + weather.zone * 1000).toISOString().slice(0, 16);
const HOUR = 3_600_000;
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/search")) return res.end(JSON.stringify({ results: [{ name: "Warsaw", country: "Poland", latitude: 52.23, longitude: 21.01 }] }));
  weather.asked++;
  if (weather.down) return res.writeHead(503).end("{}");
  // the hours and days of three days from midnight there; the temperature of an hour is its number
  const now = Date.now() + ahead;
  const midnight = Date.parse(`${there(now).slice(0, 10)}T00:00Z`) - weather.zone * 1000;
  const [hours, days] = [[...Array(72)].map((_, i) => there(midnight + i * HOUR)), [0, 1, 2].map((i) => there(midnight + i * 24 * HOUR).slice(0, 10))];
  res.end(
    JSON.stringify({
      utc_offset_seconds: weather.zone,
      current: { time: there(Math.floor(now / 900_000) * 900_000), temperature_2m: 77, weather_code: 3, is_day: 1 },
      hourly: { time: hours, temperature_2m: hours.map((_, i) => i), weather_code: hours.map(() => 61) },
      daily: { time: days, temperature_2m_min: [1, 2, 3], temperature_2m_max: [11, 12, 13], weather_code: [3, 61, 71] },
    }),
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const [KDC_GEOCODING_URL, KDC_FORECAST_URL] = ["search", "forecast"].map((what) => `http://127.0.0.1:${server.address().port}/${what}`);

// ---- the remembered files ----

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const damaged = mkdtempSync(join(scratch, "damaged-"));
for (const name of ["away", "places", "pictures"]) {
  writeFileSync(join(damaged, `${name}.json`), '{ "half": {"');
  linkSync(join(damaged, `${name}.json`), join(damaged, `${name}.old`)); // the same file under a second name
}
writeFileSync(join(damaged, "pixel.png"), Buffer.from(PIXEL, "base64"));
test("a remembered file is replaced as a whole, never written over, and a damaged one starts fresh", { state: damaged, env: { KDC_GEOCODING_URL, KDC_FORECAST_URL } }, async (b) => {
  await awayOn(b, {}); // off at first: the damaged file was left alone
  b.put("dial", "dial", { face: "weather", place: "Warsaw" });
  await b.shows("dial", "Warsaw");
  b.put("dial.1", "dial", { picture: join(damaged, "pixel.png"), adjust: "zoom" });
  await until(() => b.images["dial.1"]?.includes("<image"), "the picture");
  b.turn("dial.1", 4);
  for (const [name, has] of [["away", "phoneId"], ["places", "warsaw"], ["pictures", join(damaged, "pixel.png")]]) {
    await until(() => b.read(`${name}.json`).startsWith("{\n") && has in JSON.parse(b.read(`${name}.json`)), `${name}.json to be written`);
    assert.equal(b.read(`${name}.old`), '{ "half": {"', `${name}.json was written over in place`);
  }
  await sleep(200);
  assert.deepEqual(readdirSync(damaged).filter((n) => /json./.test(n)), [], "nothing is left beside them");
});

// ---- how old the weather is ----

const forecasts = { KDC_GEOCODING_URL, KDC_FORECAST_URL, TZ: "UTC", NODE_OPTIONS: `--require ${MOVED}` };
const EVENING = Date.parse("2027-03-10T21:40:00Z"); // a Wednesday
const MINUTE = 60_000;
async function askedAgain(times, what) {
  const want = weather.asked + times;
  await until(() => weather.asked >= want, what);
  await sleep(300);
  assert.equal(weather.asked, want, what);
}

test("a weather that did not come is asked for again after a minute, then less often", { env: forecasts, before: async () => (clock(EVENING), Object.assign(weather, { asked: 0, down: false, zone: 0 })) }, async (b) => {
  b.put("dial", "dial", { face: "weather", place: "Warsaw|52.23|21.01", clock: "24", motion: "no" });
  await b.shows("dial", "77°");
  later(14 * MINUTE);
  await askedAgain(0, "no more than every quarter of an hour while all is well");
  weather.down = true;
  later(2 * MINUTE);
  await askedAgain(1, "after a quarter of an hour");
  later(61_000);
  await askedAgain(1, "a minute after the failure");
  later(61_000);
  await askedAgain(0, "not after another one");
  later(60_000);
  await askedAgain(1, "but after two");
  // the computer sleeps; the network is not up yet when it wakes
  later(8 * HOUR);
  await askedAgain(1, "at once after a long sleep");
  weather.down = false;
  later(61_000);
  await askedAgain(1, "and again after a minute, not after four");
  await b.shows("dial", "77°");
  later(14 * MINUTE);
  await askedAgain(0, "and as seldom as before once it came");
  weather.down = true;
  later(2 * MINUTE);
  await askedAgain(1, "down once more");
  later(-2 * HOUR); // the computer's clock was ahead, and is put right
  await askedAgain(1, "whatever the clock did");
});

test("weather that is old says from when it is, its hours start now, and after a day it is gone", { env: forecasts, before: async () => (clock(EVENING), Object.assign(weather, { down: false, zone: 9 * 3600 })) }, async (b) => {
  b.put("dial", "dial", { face: "weather", place: "Tokyo|35.68|139.69", clock: "24", motion: "no" });
  await b.shows("dial", "77°"); // it is 6:40 on Thursday there
  weather.down = true;
  later(50 * MINUTE);
  await sleep(300);
  assert.equal(b.words("dial"), "77° / Tokyo · Cloudy");
  later(20 * MINUTE);
  await b.shows("dial", "77° / Tokyo · Cloudy / from 21:40");
  b.turn("dial", 1);
  await b.shows("dial", "8° / 08:00 · Rain / from 21:40"); // it is 7:50 there
  later(5 * HOUR);
  await b.shows("dial", "13° / 13:00 · Rain / from Wed 21:40"); // Thursday here by now
  later(12 * HOUR);
  await b.shows("dial", "25° / 01:00 · Rain / from Wed 21:40"); // Friday there: 0:50
  b.press("dial");
  await b.shows("dial", "12° / Today · 2° / 12° / from Wed 21:40");
  later(6 * HOUR);
  await b.shows("dial", "No weather right now");
  weather.down = false;
  later(16 * MINUTE);
  await b.shows("dial", "°");
  assert.ok(!b.words("dial").includes("from"), b.words("dial"));
});

test("the clock follows the computer to another time zone", { env: forecasts, before: async () => clock(EVENING) }, async (b) => {
  b.put("dial", "dial", { clock: "24", motion: "no" });
  await b.shows("dial", "21:40 / Wednesday");
  writeFileSync(ZONE, "Asia/Tokyo");
  later(MINUTE);
  await b.shows("dial", "06:41 / Thursday");
  writeFileSync(ZONE, "UTC");
  later(MINUTE);
  await b.shows("dial", "21:42 / Wednesday");
});

await run();
