// End-to-end test: the plugin against a fake HubDeck (a WebSocket server) and a fake KDE Connect
// daemon (test/mock-kdeconnect.py) on a private session bus. Run with `npm test`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { deflateSync, inflateSync, crc32 } from "node:zlib";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "kdc-"));
const cliLog = join(scratch, "cli.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the fake phone ----
const mock = spawn("python3", ["-I", join(here, "mock-kdeconnect.py")], { stdio: ["pipe", "pipe", "inherit"] });
let mockOut = "";
mock.stdout.on("data", (d) => (mockOut += d));
const phone = (line) => mock.stdin.write(line + "\n");
/** `what`: a text, or a function that gives it once the wait is over, to say how things are by then. */
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}
await until(() => mockOut.includes("READY"), "the mock daemon");

// ---- a fake Open-Meteo ----
// It is 14:15 there; the temperature of each hour is its number (16:00 is 16°), and tomorrow's
// hours go on from 24.
const weatherAsked = { search: 0, lastForecast: "" };
const day = (d) => `2026-12-${13 + d}`;
const hourly = [...Array(72)].map((_, i) => `${day(Math.floor(i / 24))}T${String(i % 24).padStart(2, "0")}:00`);
const forecast = {
  latitude: 52.23,
  longitude: 21.01,
  current: { time: "2026-12-13T14:15", temperature_2m: 21.4, weather_code: 2, is_day: 1 },
  hourly: { time: hourly, temperature_2m: hourly.map((_, i) => i), weather_code: hourly.map((_, i) => (i === 16 ? 61 : 3)) },
  daily: { time: [day(0), day(1), day(2)], temperature_2m_min: [12.1, 2.2, -3.6], temperature_2m_max: [24.2, 9.8, 1.4], weather_code: [2, 61, 71] },
};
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
    : forecast;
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
const opened = [];
const images = {};
/** what the plugin put into HubDeck's log */
const logs = [];
/** context -> what is told each picture sent for it, while someone watches */
const watched = {};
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
    if (m.event === "setImage") {
      images[m.context] = Buffer.from(m.image.split(",")[1], "base64").toString();
      watched[m.context]?.(images[m.context]);
    }
    if (m.event === "setState") {
      states[m.context] = m.state;
      (seenStates[m.context] ??= new Set()).add(m.state);
    }
    if (m.event === "log") {
      console.log("  plugin log:", m.message);
      logs.push(m.message);
    }
    if (m.event === "getState") ws.send(JSON.stringify({ event: "state", state: { active: "p-main", profiles: [{ id: "p-main", name: "Main" }] } }));
    if (m.event === "switchProfile") switched.push(m.profile);
    if (m.event === "showFeedback") feedback.push(m);
    if (m.event === "openUrl") opened.push(m.url);
  });
});

const plugin = spawn("node", [join(root, "plugin.js")], {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, HOME: scratch, PATH: `${join(here, "bin")}:${process.env.PATH}`, FAKE_CLI_LOG: cliLog, FAKE_LOGINCTL_LOG: join(scratch, "loginctl.log"), KDC_STATE_DIR: scratch, FAKE_WPCTL_STATE: join(scratch, "volume"), KDC_GEOCODING_URL: `${weatherBase}/search`, KDC_FORECAST_URL: `${weatherBase}/forecast`, KDC_MEMORY_EVERY: "2000", KDC_VIDEO_AT_MOST: "2500", KDC_SCROLL_DEVICE: join(scratch, "scroll.bin"), HUBDECK_PORT: String(port), HUBDECK_PLUGIN: "io.github.catjak.kdeconnect", HUBDECK_TOKEN: "secret" },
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
  "keys.10": ["sms", { to: "--help", message: "Hi", confirm: "no" }],
  "h2/dial": ["dial", { face: "status", turn: "phonevolume", press: "playpause", apps: "messages", popup: 3 }],
};
const toHubDeck = (m) => socket.send(JSON.stringify(m));
for (const [context, [action, settings]] of Object.entries(keys)) toHubDeck({ event: "willAppear", action, context, settings });
const turn = (context, ticks) => toHubDeck({ event: "dialRotate", action: keys[context][0], context, settings: keys[context][1], ticks });
const shows = (context, what, ...words) =>
  until(() => words.every((w) => images[context]?.includes(w)), () => `${context} to show ${words.join(", ")} (${what}); it shows ${JSON.stringify((images[context] ?? "").match(/>[^<]+</g)?.map((s) => s.slice(1, -1)))}`);
// A press as HubDeck 0.2.5 sends it to a plugin's action (engine/mod.rs, on_input): keyDown at the
// push and keyUp at the release. On a control that also has a hold or a double press bound, the
// push waits for the gesture and the release sends keyUp alone: the plugin never gets keyDown.
const withGestures = new Set(["h2/dial", "dial.4"]);
const key = (event, context) => toHubDeck({ event, action: keys[context][0], context, settings: keys[context][1] });
const press = (context) => {
  if (!withGestures.has(context)) key("keyDown", context);
  key("keyUp", context);
};
/** Two quick presses on a control with gestures: each release is a keyUp alone, 150 ms apart. */
const pressTwice = async (context) => {
  assert.ok(withGestures.has(context));
  key("keyUp", context);
  await sleep(150);
  key("keyUp", context);
};
const title = (context, want, what) => until(() => titles[context] === want, () => `${context} to read ${JSON.stringify(want)} (${what}); it reads ${JSON.stringify(titles[context])}`);
const called = (text) => until(() => mockOut.includes(`CALL ${text}`), `the daemon to get "${text}"`);

// ---- pictures for the dial's background ----
function pngFile(w, h, depth, type, rows) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  [head[8], head[9]] = [depth, type];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
/**
 * A real PNG, w x h, that says where each of its pixels is: red grows from left to right and
 * green from top to bottom, both from 0 to 255 over the whole picture. What the dial shows of it
 * tells which part that is.
 */
function png(w, h) {
  const rows = Buffer.alloc((w * 3 + 1) * h); // each row's filter stays 0: none
  for (let y = 0; y < h; y++) {
    for (let x = 0, o = y * (w * 3 + 1) + 1; x < w; x++, o += 3) [rows[o], rows[o + 1], rows[o + 2]] = [Math.round((255 * (x + 0.5)) / w), Math.round((255 * (y + 0.5)) / h), 128];
  }
  return pngFile(w, h, 8, 2, rows);
}
/** A real PNG, w x h, all white: one bit a pixel, so even an enormous one is a small file. */
function blank(w, h) {
  const rows = Buffer.alloc((Math.ceil(w / 8) + 1) * h, 0xff);
  for (let y = 0; y < h; y++) rows[y * (Math.ceil(w / 8) + 1)] = 0;
  return pngFile(w, h, 1, 0, rows);
}
// made with Pillow. 60 x 40, coloured as png() colours: plain, and stored on its side with a
// camera's note to show it turned a quarter clockwise (EXIF orientation 6)
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
const JPEG_TURNED = "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
// 6 x 4, in CMYK colours, which neither the plugin nor HubDeck's renderer reads
const JPEG_CMYK = "/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/8AAFAgABAAGBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwDQ+Hf/ACDj/uit3/hEdF/59v5UV6dX/9k=";
/**
 * A real GIF, w x h, of `n` pictures that each show for `delay` hundredths of a second. Each is
 * coloured as png() colours, in 16 steps each way, with a palette of its own whose blue says
 * which picture it is: 20 for the first, 20 more for each next. `clear`: the top left sixteenth
 * each way is see-through. The pixels are packed the plain way: one code each.
 */
function gif(w, h, n, delay, { clear = false } = {}) {
  const le16 = (v) => Buffer.from([v & 255, v >> 8]);
  const parts = [Buffer.from("GIF89a"), le16(w), le16(h), Buffer.from([0, 0, 0]), Buffer.from([0x21, 0xff, 11]), Buffer.from("NETSCAPE2.0"), Buffer.from([3, 1, 0, 0, 0])];
  for (let i = 0; i < n; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 4, clear ? 0x05 : 0x04]), le16(delay), Buffer.from([0, 0, 0x2c]), le16(0), le16(0), le16(w), le16(h), Buffer.from([0x87]));
    parts.push(Buffer.from([...Array(256)].flatMap((_, c) => [Math.round((255 * ((c >> 4) + 0.5)) / 16), Math.round((255 * ((c & 15) + 0.5)) / 16), 20 + 20 * i])));
    // codes of nine bits: "forget all" (256) often enough that they never grow, and "the end" (257)
    const bytes = [];
    let [held, count, since] = [0, 0, 254];
    const put = (code) => {
      held |= code << count;
      for (count += 9; count >= 8; count -= 8, held >>= 8) bytes.push(held & 255);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (since === 254) {
          put(256);
          since = 0;
        }
        put((Math.floor((x * 16) / w) << 4) | Math.floor((y * 16) / h));
        since++;
      }
    }
    put(257);
    if (count) bytes.push(held & 255);
    parts.push(Buffer.from([8]));
    for (let at = 0; at < bytes.length; at += 255) parts.push(Buffer.from([Math.min(255, bytes.length - at), ...bytes.slice(at, at + 255)]));
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat([...parts, Buffer.from([0x3b])]);
}
/** Is there an ffmpeg here? The plugin plays a video with it, and the videos tried here are made with it. */
const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
/** How ffmpeg is told to store a video: H.264 in an MP4 as HD video is (BT.709 colours), VP8 and VP9 in a WebM. */
const H264 = ["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const VP8 = ["-c:v", "libvpx", "-crf", "4", "-b:v", "4M"];
const VP9 = ["-c:v", "libvpx-vp9", "-crf", "12", "-b:v", "0"];
/**
 * A real video, w x h, of `n` pictures, `rate` of them a second, made with ffmpeg. Each is
 * coloured as gif()'s are: in 16 steps each way, whose edges say where a pixel is even when the
 * video's packing shifts the colours a little, with a blue that says which picture it is: 20
 * for the first, 20 more for each next (`blue(i)` for another one). `stored`: see above; anything else ffmpeg
 * is to be told comes before the file's name.
 */
const stepped = (at, of) => Math.round((255 * (Math.floor((at * 16) / of) + 0.5)) / 16);
function video(name, w, h, n, rate, stored, { blue = (i) => 20 + 20 * i } = {}) {
  const raw = Buffer.alloc(w * h * 3 * n);
  for (let i = 0, o = 0; i < n; i++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++, o += 3) [raw[o], raw[o + 1], raw[o + 2]] = [stepped(x, w), stepped(y, h), blue(i)];
  }
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", String(rate), "-i", "pipe:0", ...stored, join(scratch, name)], { input: raw, maxBuffer: 1 << 28 });
  assert.equal(made.status, 0, `ffmpeg made ${name}: ${made.stderr}`);
  return join(scratch, name);
}
/** The pixels of a JPEG as the plugin has ffmpeg write it (240 x 240): [r, g, b] at (x, y). Read by the plugin's own jpeg.js. */
function jpegPixelsOf(bytes) {
  let [rows, size] = [null, null];
  require("../jpeg.js").decode(bytes, ({ width, height }) => {
    [rows, size] = [Buffer.alloc(width * height * 3), [width, height]];
    let y = 0;
    return (row, at = 0) => row.copy ? row.copy(rows, y++ * width * 3, at, at + width * 3) : rows.set(row.subarray(at, at + width * 3), y++ * width * 3);
  });
  assert.deepEqual(size, [240, 240], "the dial's square is 240 x 240");
  return (x, y) => [...rows.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)];
}
// 6 x 4, made with Pillow
const WEBP = "UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoGAAQAAsBMJaACdLoAA5gA/ug4v8W0joVOr/5Z/75PfJwgAAA=";
const file = (name, bytes) => {
  writeFileSync(join(scratch, name), bytes);
  return join(scratch, name);
};
/** New settings for a control, as HubDeck sends them when they are changed in its window. */
const settle = (context, settings) => {
  keys[context] = [keys[context][0], { ...keys[context][1], ...settings }];
  toHubDeck({ event: "willAppear", action: keys[context][0], context, settings: keys[context][1] });
};
/** The pixels of a PNG as the plugin writes it (240 x 240, RGB or RGBA, 8 bits): [r, g, b] at (x, y). */
function pixelsOf(bytes) {
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[24]], [240, 240, 8], "the dial's cut is 240 x 240, 8 bits");
  const n = bytes[25] === 6 ? 4 : 3;
  const packed = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") packed.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(packed));
  const [w, stride] = [240 * n, 240 * n + 1];
  for (let y = 0; y < 240; y++) {
    const [filter, line] = [raw[y * stride], raw.subarray(y * stride + 1, (y + 1) * stride)];
    const above = y ? raw.subarray((y - 1) * stride + 1, y * stride) : Buffer.alloc(w);
    for (let i = 0; i < w; i++) {
      const [a, b, c] = [i >= n ? line[i - n] : 0, above[i], i >= n ? above[i - n] : 0];
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
    }
  }
  return (x, y) => [...raw.subarray(y * stride + 1 + x * n, y * stride + 4 + x * n)];
}
/** The straight line through points [at, value]: [slope, value at 0]. */
function line(points) {
  const n = points.length;
  const [mx, my] = [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
  const slope = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return [slope, my - slope * mx];
}
/**
 * The same for gif()'s colours, which come in 16 steps: [how many pixels the whole picture takes,
 * where it starts], from where each step to the next is crossed. `value(i)`: the colour at pixel i.
 */
function steps(value) {
  const edges = [];
  for (let k = 1; k < 16; k++) {
    const middle = (255 * k) / 16;
    for (let i = 0; i < 239; i++) {
      const [a, b] = [value(i), value(i + 1)];
      if (a < middle && b >= middle) edges.push([k / 16, i + 0.5 + (middle - a) / (b - a)]);
    }
  }
  return edges.length >= 2 ? line(edges) : [NaN, NaN];
}
const looked = { image: "", found: null };
/**
 * The background picture in what the dial shows, or null: its kind, how much it is darkened and
 * where the whole picture sits. `fitted`: the plugin cut the dial's square out of it; where the
 * whole of it would sit is then worked out from the colours, which png() made say where they are.
 * `at(x, y)`: the colour of a pixel of that square.
 */
const behind = (context) => {
  if (looked.image === images[context]) return looked.found;
  const m = images[context]?.match(/<image href="data:image\/(\w+);base64,([A-Za-z0-9+\/=]+)" x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)" preserveAspectRatio="none"\/>(<rect width="240" height="240" fill="#000000" opacity="([\d.]+)"\/>)?/);
  let found = m ? { kind: m[1], fitted: false, x: +m[3], y: +m[4], width: +m[5], height: +m[6], dark: m[8] === undefined ? 0 : +m[8] } : null;
  if (found?.kind === "png" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240) {
    const at = pixelsOf(Buffer.from(m[2], "base64"));
    if (at(120, 120)[2] === 128) {
      // red / 255 is how far across the whole picture a pixel is: (x + 0.5 - where it starts) / its width
      const [across, left] = line([...Array(240)].map((_, x) => [x + 0.5, at(x, 120)[0] / 255]));
      const [down, top] = line([...Array(240)].map((_, y) => [y + 0.5, at(120, y)[1] / 255]));
      found = { ...found, fitted: true, at, x: -left / across, y: -top / down, width: 1 / across, height: 1 / down };
    } else {
      // one of gif()'s pictures: its blue says which
      const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
      found = { ...found, fitted: true, at, x, y, width, height };
    }
  }
  if (found?.kind === "jpeg" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240 && m[2].length > 2000) {
    // one of video()'s pictures, cut by ffmpeg for the plugin: coloured as gif()'s are, and its blue says which
    const at = jpegPixelsOf(Buffer.from(m[2], "base64"));
    const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
    found = { ...found, fitted: true, at, x, y, width, height };
  }
  [looked.image, looked.found] = [images[context], found];
  return found;
};
/** Is the picture as wanted? Where it sits may be a pixel and a half off: it is worked out from colours. */
const sitsNow = (context, want) => Object.entries(want).every(([k, v]) => (typeof v === "number" && k !== "dark" ? Math.abs(behind(context)?.[k] - v) <= 1.5 : behind(context)?.[k] === v));
const sits = (context, want, what) =>
  until(() => sitsNow(context, want), `${context}'s picture to be ${JSON.stringify(want)} (${what})`, 5000).catch((e) => {
    throw new Error(`${e.message}; it is ${JSON.stringify(behind(context))}`);
  });

/** Which of gif()'s pictures the dial shows now (0 is the first), or -1: none. */
const shownOf = (context) => {
  const at = behind(context)?.at;
  return at ? Math.round((at(120, 120)[2] - 20) / 20) + 0 : -1; // + 0: a video's first picture, a shade under 20, is 0 and not -0
};
/** Each change of gif()'s picture on the dial for `ms`: [[when (ms from the start), which picture]]. */
async function watch(context, ms) {
  const [began, changes] = [Date.now(), []];
  watched[context] = () => {
    const shown = shownOf(context);
    if (shown !== changes.at(-1)?.[1]) changes.push([Date.now() - began, shown]);
  };
  await sleep(ms);
  delete watched[context];
  return changes;
}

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
    await title("keys.3", "Sent\n(text only)", "pressed");
  });
  await step("notifications: count, newest, and an app filter", async () => {
    phone("notify n1 WhatsApp Hi there");
    phone("notify n2 Messages Bob");
    await title("keys.4", "2\nMessages: Bob", "two notes");
    await title("keys.5", "1\nBob", "filtered to Messages");
  });
  await step("pressing dismisses the newest notification", async () => {
    await sleep(800); // a press in the moment a message comes is not taken for that one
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
    await title("keys.6", "Sent to\nphone", "sent");
    assert.deepEqual(readFileSync(cliLog, "utf8").trim().split("\n"), ["--device", "phone1", "--send-sms=On my way", "--destination=+15551234"]);
  });
  await step("a quick text to something that isn't a number is not sent", async () => {
    const before = readFileSync(cliLog, "utf8");
    press("keys.10");
    await title("keys.10", "Check the\nnumber", "refused");
    assert.equal(readFileSync(cliLog, "utf8"), before, "kdeconnect-cli was not run");
  });
  await step("an armed quick text disarms after 3 seconds", async () => {
    await sleep(2100); // the "Sent to phone" notice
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
  await step("dial: a call takes the screen, and a press hides it", async () => {
    phone("ring Mum");
    await shows("dial", "the call", "Incoming call", ">Mum<");
    press("dial");
    await shows("dial", "its face again", new Date().toLocaleDateString([], { weekday: "long" }));
    phone("answered");
    await title("keys.2", null, "answered");
  });
  await step("dial: a missed call says so", async () => {
    phone("ring Bob");
    await shows("dial", "the call", "Incoming call", ">Bob<");
    phone("missed Bob");
    await shows("dial", "missed", "Missed call", ">Bob<");
    press("keys.2");
    await title("keys.2", null, "missed calls cleared");
  });
  await step("dial: drawn in HubDeck's own font, or the one picked", async () => {
    assert.match(images["dial"], /font-family="IBM Plex Sans"/);
    keys["dial.5"] = ["dial", { font: "liberation-serif" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.5", settings: keys["dial.5"][1] });
    await shows("dial.5", "the clock in Liberation Serif", 'font-family="Liberation Serif, Tinos, IBM Plex Sans"');
    assert.ok(!images["dial.5"].includes('font-family="IBM Plex Sans"'), "all of it in the font picked");
    turn("dial.5", 1);
    await shows("dial.5", "the volume ring in it too", "Volume", 'font-family="Liberation Serif, Tinos, IBM Plex Sans"');
    toHubDeck({ event: "willDisappear", action: "dial", context: "dial.5" });
  });
  await step("dial: every font offered in the settings can be drawn and measured", async () => {
    const draw = require(join(root, "dial.js"));
    const { FONTS } = require(join(root, "metrics.js"));
    const offered = manifest.actions.find((a) => a.id === "dial").params.find((p) => p.key === "font").options.map(([key]) => key);
    assert.deepEqual(offered, Object.keys(draw.FAMILIES), "the settings offer exactly the fonts dial.js knows");
    assert.deepEqual(Object.keys(FONTS), Object.keys(draw.FAMILIES), "and each has its letter widths");
    for (const [key, families] of Object.entries(draw.FAMILIES)) assert.ok(families.endsWith("IBM Plex Sans"), `${key} falls back to HubDeck's own`);
    keys["dial.5"] = ["dial", { font: "a font that isn't offered" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.5", settings: keys["dial.5"][1] });
    await shows("dial.5", "HubDeck's own for a font it doesn't know", 'font-family="IBM Plex Sans"');
    toHubDeck({ event: "willDisappear", action: "dial", context: "dial.5" });
  });
  await step("dial: turning changes the computer's volume", async () => {
    turn("dial", 3);
    await shows("dial", "volume ring", "Volume", ">48<");
  });
  await step("dial: turning can scroll, up/down or left/right, either way round, as many wheel clicks as picked", async () => {
    // scroll.py writes the events it would send a uinput device to a file (KDC_SCROLL_DEVICE)
    const file = join(scratch, "scroll.bin");
    const events = () => {
      const b = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
      const out = [];
      for (let at = 0; at + 24 <= b.length; at += 24) out.push([b.readUInt16LE(at + 16), b.readUInt16LE(at + 18), b.readInt32LE(at + 20)]);
      return out;
    };
    keys["dial.6"] = ["dial", { turn: "scroll", scrollamount: 3 }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    turn("dial.6", 2);
    await until(() => events().length >= 2, "the first scroll");
    turn("dial.6", -1);
    keys["dial.6"] = ["dial", { turn: "scroll", scrollaxis: "horizontal" }];
    await until(() => events().length >= 4, "the second scroll");
    turn("dial.6", -2);
    await until(() => events().length >= 6, "the sideways scroll");
    keys["dial.6"] = ["dial", { turn: "scroll", scrollway: "down", scrollamount: 2 }];
    turn("dial.6", 1);
    await until(() => events().length >= 8, "the reversed scroll");
    // EV_REL (2) REL_WHEEL (8) or REL_HWHEEL (6), then EV_SYN SYN_REPORT
    assert.deepEqual(events(), [[2, 8, 6], [0, 0, 0], [2, 8, -3], [0, 0, 0], [2, 6, -2], [0, 0, 0], [2, 8, -2], [0, 0, 0]]);
    assert.ok(!(images["dial.6"] ?? "").includes("scroll"), "no notice that it can't scroll");
    toHubDeck({ event: "willDisappear", action: "dial", context: "dial.6" });
  });
  await step("dial: a press goes to the next face, the weather as HubDeck draws its own", async () => {
    press("dial");
    await shows("dial", "weather", ">21°<", "Warsaw · Some sun");
    assert.match(weatherAsked.lastForecast, /hourly=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=3/);
  });
  await step("dial: the sky moves", async () => {
    const before = images["dial"];
    await until(() => images["dial"] !== before && images["dial"].includes("Warsaw · Some sun"), "another picture of the same weather", 1500);
  });
  await step("dial: on the weather, turning goes through the next hours", async () => {
    turn("dial", 2);
    await shows("dial", "two hours on", ">16°<", "16:00 · Rain");
    turn("dial", -5);
    await shows("dial", "back to now, no further", ">21°<", "Warsaw · Some sun");
    turn("dial", 40);
    await shows("dial", "the last hour it has", ">37°<", "13:00 · Cloudy");
    turn("dial", -40);
    await shows("dial", "now", "Warsaw · Some sun");
  });
  await step("dial: on the weather, a press shows today, tomorrow, three days, then the next face", async () => {
    press("dial");
    await shows("dial", "today", ">24°<", "Today · 12° / 24°");
    press("dial");
    await shows("dial", "tomorrow", ">10°<", "Tomorrow · 2° / 10°");
    press("dial");
    await shows("dial", "three days", "Today 12° / 24°", "Tomorrow 2° / 10°", "-4° / 1°", ">Snow<");
    press("dial");
    await shows("dial", "the phone face", "Pixel", "12%");
    press("dial");
    await shows("dial", "the clock", new Date().toLocaleDateString([], { weekday: "long" }));
    press("dial");
    await shows("dial", "the weather again, at now", ">21°<", "Warsaw · Some sun");
  });
  await step("dial: a typed place can be narrowed by region or country", async () => {
    keys["dial.2"] = ["dial", { face: "weather", place: "Springfield, Illinois", motion: "no" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.2", settings: keys["dial.2"][1] });
    await shows("dial.2", "the Illinois one", "Springfield · Some sun");
    assert.match(weatherAsked.lastForecast, /latitude=39.8000&longitude=-89.6400/);
  });
  await step("dial: with motion off the picture stays still", async () => {
    const before = images["dial.2"];
    await sleep(700);
    assert.equal(images["dial.2"], before);
  });
  await step("dial: a place that isn't found says how to narrow it", async () => {
    keys["dial.3"] = ["dial", { face: "weather", place: "Springfield, France" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.3", settings: keys["dial.3"][1] });
    await shows("dial.3", "a hint", ">Weather<", "No place called", "add the");
  });
  await step("dial: a name several places have is picked on the dial", async () => {
    keys["dial.4"] = ["dial", { face: "weather", place: "Springfield", weatherpress: "refresh" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.4", settings: keys["dial.4"][1] });
    await shows("dial.4", "the first Springfield", "Which place?", ">Springfield<", "Missouri, United States", 'data-at="1/2"');
    turn("dial.4", 1);
    await shows("dial.4", "the second", "Illinois, United States", 'data-at="2/2"');
    press("dial.4");
    await shows("dial.4", "its weather", "Springfield · Some sun");
    assert.match(weatherAsked.lastForecast, /latitude=39.8000&longitude=-89.6400/);
    assert.deepEqual(JSON.parse(readFileSync(join(scratch, "places.json"), "utf8")).springfield, { name: "Springfield", latitude: 39.8, longitude: -89.64 });
  });
  await step("dial: the place picked is remembered, not asked again", async () => {
    const before = weatherAsked.search;
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.4", settings: keys["dial.4"][1] });
    await shows("dial.4", "its weather", "Springfield · Some sun");
    await sleep(300);
    assert.equal(weatherAsked.search, before, "no search for a place picked before");
  });
  await step("dial: a press can refresh the weather", async () => {
    weatherAsked.lastForecast = "";
    press("dial.4");
    await until(() => weatherAsked.lastForecast.includes("latitude=39.8000"), "the weather to be asked for again");
  });
  await step("dial: a place picked with HubDeck's city search needs no lookup", async () => {
    const before = weatherAsked.search;
    keys["dial.0"] = ["dial", { face: "weather", place: "Kraków|50.0614|19.9366", weatherpress: "forecast", units: "imperial" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.0", settings: keys["dial.0"][1] });
    await shows("dial.0", "the picked place", "Kraków · Some sun", ">21°<");
    assert.equal(weatherAsked.search, before, "no geocoding for a picked place");
    assert.match(weatherAsked.lastForecast, /latitude=50.0614&longitude=19.9366.*temperature_unit=fahrenheit/);
  });
  await step("dial: a press can open the forecast HubDeck's own weather opens", async () => {
    press("dial.0");
    await until(() => opened.includes("https://www.meteoblue.com/en/weather/week/50.061N19.937E"), `the forecast to open; opened ${JSON.stringify(opened)}`);
  });
  await step("dial: a new message takes the screen", async () => {
    phone("notify m1 Messages Mum|Dinner on Sunday?");
    await shows("dial", "a message", "Messages", "Mum", "Dinner on Sunday?");
    await shows("h2/dial", "a message from an app it shows", "Mum");
  });
  await step("dial: a message from an app a dial leaves out doesn't take that dial", async () => {
    phone("notify m2 WhatsApp Ola|See you at 8");
    await shows("dial", "the second message", "Ola", 'data-at="2/2"');
    await sleep(300);
    assert.ok(images["h2/dial"].includes("Mum"), "h2/dial still shows Mum");
  });
  await step("dial: turning goes through the messages", async () => {
    turn("dial", -1);
    await shows("dial", "back to the first", "Mum", 'data-at="1/2"');
  });
  await step("dial: a press dismisses the message shown, on the phone too", async () => {
    press("dial");
    await called("dismiss m1");
    await shows("dial", "the one left", "Ola");
  });
  await step("dial: the phone clearing a message clears the dial", async () => {
    phone("unnotify m2");
    await shows("dial", "back to its face", "Warsaw · Some sun");
  });
  await step("dial: a notification updated many times at once is read once or twice, not every time", async () => {
    phone("notify f1 Files Downloading|1%");
    await shows("dial", "the download", "Downloading");
    const reads = () => mockOut.split("CALL read f1").length - 1;
    const before = reads();
    phone("flood f1 40");
    await sleep(800);
    assert.ok(reads() - before >= 1 && reads() - before <= 3, `read ${reads() - before} times`);
    phone("unnotify f1");
    await shows("dial", "back to its face", "Warsaw · Some sun");
  });
  await step("dial: characters a picture can't carry are left out of a message", async () => {
    phone("notify c1 Messages Eve|ding\u0007dong\u001b[31m");
    await shows("dial", "the message", ">Eve<", "dingdong[31m");
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(images["dial"]), "no control characters in the picture");
    phone("unnotify c1");
    await shows("dial", "back to its face", "Warsaw · Some sun");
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
    phone("media 1 Midnight City|M83"); // something plays: KDE Connect has no volume otherwise
    await shows("h2/dial", "its face again", "5G");
    turn("h2/dial", 2);
    await called("phonevolume 60");
    await shows("h2/dial", "volume ring", "Phone volume", ">60<");
    phone("mediaover");
  });
  await step("dial: with nothing waiting, a press plays or pauses the computer's player", async () => {
    phone("unnotify m3");
    await shows("h2/dial", "no badge", "5G");
    await until(() => !images["h2/dial"].includes("new<"), "the badge to go");
    press("h2/dial");
    await called("PlayPause");
  });
  await step("dial: two quick presses on a dial with gestures are two presses", async () => {
    const count = () => mockOut.split("PlayPause").length - 1;
    const before = count();
    await pressTwice("h2/dial");
    await until(() => count() >= before + 2, "both presses to arrive");
    await sleep(400);
    assert.equal(count(), before + 2, "two presses, no more");
  });
  await step("dial: the colour and background picked are drawn", async () => {
    keys["dial.6"] = ["dial", { face: "clock", color: "teal", background: "black" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    await shows("dial.6", "the black background", "#0a0a0a");
    turn("dial.6", 1);
    await shows("dial.6", "its volume ring, teal on black", ">Volume<", "#5eead4", "#0a0a0a");
    assert.ok(!images["dial.6"].includes("#c4b5fd") && !images["dial.6"].includes("#1d1a2b"), "nothing left in the dial's own purple");
    // another dial keeps its own colours
    await sleep(1200); // every dial is drawn again meanwhile
    assert.ok(images["h2/dial"].includes("#1d1a2b"), "the other dial's own background");
    assert.ok(!images["h2/dial"].includes("#5eead4") && !images["h2/dial"].includes("#0a0a0a"), "no teal or black on the other dial");
    // values the dial does not know
    keys["dial.6"][1] = { face: "clock", color: "#ff0000", background: "nope" };
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    await shows("dial.6", "the dial's own background", "#1d1a2b");
  });
  await step("dial: the colour's intensity is drawn, with letters that can be read on it", async () => {
    keys["dial.6"][1] = { face: "clock", color: "blue", intensity: "deep", background: "navy" };
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    turn("dial.6", 1);
    await shows("dial.6", "its volume ring, royal blue on navy", ">Volume<", 'stroke="#1d4ed8"', "#14213d");
    assert.ok(!images["dial.6"].includes("#93c5fd"), "nothing left in pastel blue");
    // an intensity the dial does not know is pastel
    keys["dial.6"][1] = { face: "clock", color: "blue", intensity: "neon" };
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    turn("dial.6", 1);
    await shows("dial.6", "pastel blue", ">Volume<", 'stroke="#93c5fd"');
    toHubDeck({ event: "willDisappear", action: "dial", context: "dial.6" });
    const draw = require(join(root, "dial.js"));
    const params = manifest.actions.find((a) => a.id === "dial").params;
    const offered = (key) => params.find((p) => p.key === key).options.map(([value]) => value);
    assert.deepEqual(offered("color"), Object.keys(draw.COLORS), "the settings offer exactly the colours dial.js knows");
    assert.deepEqual(offered("intensity"), draw.INTENSITIES, "and exactly its intensities");
    assert.equal(params.find((p) => p.key === "intensity").default, draw.INTENSITIES[0], "pastel unless another is picked");
    const pastels = { purple: "#c4b5fd", blue: "#93c5fd", teal: "#5eead4", green: "#86efac", amber: "#fcd34d", orange: "#fdba74", red: "#fca5a5", pink: "#f9a8d4", white: "#f2f0f7" };
    assert.deepEqual(Object.fromEntries(Object.entries(draw.COLORS).map(([key, tones]) => [key, tones[0]])), pastels, "pastel is each colour as it was");
    for (const tones of Object.values(draw.COLORS)) assert.ok(tones.length === draw.INTENSITIES.length && tones.every((tone) => /^#[0-9a-f]{6}$/.test(tone)), "a colour for every intensity");
    // on every colour, intensity and background: the badge's letters and the small coloured words can be read
    const brightness = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a, b) => (Math.max(brightness(a), brightness(b)) + 0.05) / (Math.min(brightness(a), brightness(b)) + 0.05);
    const picture = (uri) => Buffer.from(uri.split(",")[1], "base64").toString();
    const note = { appName: "Messages", title: "Mum", text: "Hi", at: 0 };
    for (const color of Object.keys(draw.COLORS)) {
      for (const [level, intensity] of draw.INTENSITIES.entries()) {
        for (const [background, { top }] of Object.entries(draw.BACKGROUNDS)) {
          const which = `${color}, ${intensity}, on ${background}`;
          draw.look({ color, intensity, background });
          const fill = draw.COLORS[color][level];
          const clock = picture(draw.clock(new Date(), { waiting: 2 }));
          assert.ok(clock.includes(`rx="12" fill="${fill}"`), `the badge in the colour picked (${which})`);
          const letters = clock.match(/fill="(#[0-9a-f]{6})" text-anchor="middle">2 new</)[1];
          assert.ok(contrast(letters, fill) >= contrast(letters === "#ffffff" ? "#14121a" : "#ffffff", fill), `the badge's letters the better of white and dark (${which})`);
          assert.ok(contrast(letters, fill) >= 3, `the badge's letters can be read (${which}: ${contrast(letters, fill).toFixed(1)})`);
          const words = picture(draw.message(note, 0, 1)).match(/fill="(#[0-9a-f]{6})" text-anchor="middle">Messages</)[1];
          assert.ok(draw.COLORS[color].slice(0, level + 1).includes(words), `small words in the colour picked or a lighter one of it (${which})`);
          assert.ok(contrast(words, top) >= 4.5, `small words can be read (${which}: ${contrast(words, top).toFixed(1)})`);
        }
      }
    }
    draw.look({ color: "red", intensity: "deep" });
    assert.match(picture(draw.message(note, 0, 1)), /fill="#ef4444" text-anchor="middle">Messages</, "small words lighter than a deep red");
    assert.match(picture(draw.clock(new Date(), { waiting: 2 })), /fill="#ffffff" text-anchor="middle">2 new</, "white letters on a deep red badge");
    draw.look({});
  });
  await step("dial: a low charge is a red ring, or words on a dial whose colour is red", async () => {
    // the charge is 12%, not charging, and the warning is below 20%
    await shows("h2/dial", "a red ring on the purple dial", ">12%<", ">Battery<", 'stroke="#f87171" stroke-width="10" stroke-linecap');
    assert.ok(!images["h2/dial"].includes("Low battery"));
    for (const intensity of ["pastel", "light", "deep"]) {
      keys["dial.6"] = ["dial", { face: "status", color: "red", intensity }];
      toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
      const red = { pastel: "#fca5a5", light: "#f87171", deep: "#b91c1c" }[intensity];
      await shows("dial.6", `the ring in the dial's own ${intensity} red, and the words`, ">12%<", ">Low battery<", `stroke="${red}" stroke-width="10" stroke-linecap`);
      assert.match(images["dial.6"], /fill="#f2f0f7" text-anchor="middle">Low battery</, "the words in white");
    }
    // not low: no words
    keys["dial.6"][1] = { face: "status", color: "red", intensity: "deep", low: 10 };
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    await shows("dial.6", "a charge that is not low", ">12%<", ">Battery<", 'stroke="#b91c1c" stroke-width="10" stroke-linecap');
    // charging: green, as on any dial
    keys["dial.6"][1] = { face: "status", color: "red", intensity: "deep" };
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.6", settings: keys["dial.6"][1] });
    await shows("dial.6", "low again", ">Low battery<");
    phone("battery 12 1");
    await shows("dial.6", "charging", ">Charging<", 'stroke="#86efac" stroke-width="10" stroke-linecap');
    phone("battery 12 0");
    await shows("dial.6", "unplugged", ">Low battery<");
    await title("keys.1", "12%", "unplugged");
    toHubDeck({ event: "willDisappear", action: "dial", context: "dial.6" });
  });
  await step("dial: a press sent as keyDown and keyUp counts once", async () => {
    keys["dial.5"] = ["dial", { face: "status", press: "playpause" }];
    toHubDeck({ event: "willAppear", action: "dial", context: "dial.5", settings: keys["dial.5"][1] });
    await sleep(200);
    const count = () => mockOut.split("PlayPause").length - 1;
    const before = count();
    press("dial.5");
    await until(() => count() > before, "the press to arrive");
    await sleep(400);
    assert.equal(count(), before + 1, "one press, not two");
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
  // ---- the dial's background picture ----
  await step("a picture is behind the clock face, filling the round screen", async () => {
    keys["p3/dial"] = ["dial", { clock: "24", turn: "face", weatherturn: "same", apps: "no-such-app", motion: "no" }];
    settle("p3/dial", { picture: file("wide.png", png(300, 200)) });
    // 300 x 200 fills 240 x 240 at 360 x 240: 60 cut off each side; darkened by half
    await sits("p3/dial", { kind: "png", fitted: true, x: -60, y: 0, width: 360, height: 240, dark: 0.5 }, "a wide picture");
    assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
  });
  await step("the weather face has no picture, the phone face has", async () => {
    turn("p3/dial", 1);
    await shows("p3/dial", "the weather face", "Weather");
    assert.equal(behind("p3/dial"), null);
    turn("p3/dial", 1);
    await shows("p3/dial", "the phone face", "Battery");
    await sits("p3/dial", { kind: "png", width: 360 }, "the phone face");
  });
  await step("a JPEG and a WebP are taken too, as tall as they are wide", async () => {
    settle("p3/dial", { picture: file("small.jpg", Buffer.from(JPEG, "base64")) });
    await sits("p3/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "60 x 40 JPEG");
    // a WebP goes to HubDeck as it is, and HubDeck fits it
    settle("p3/dial", { picture: `file://${file("small.webp", Buffer.from(WEBP, "base64"))}` });
    await sits("p3/dial", { kind: "webp", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "6 x 4 WebP, named as a file:// address");
    settle("p3/dial", { picture: file("tall.png", png(100, 400)) });
    await sits("p3/dial", { fitted: true, x: 0, y: -360, width: 240, height: 960 }, "a tall picture");
  });
  await step("a big photo is shrunk: the dial is sent only the square it shows", async () => {
    // 6 million pixels: more than goes to HubDeck as it is
    settle("p3/dial", { picture: file("photo.png", png(3000, 2000)) });
    await sits("p3/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "a 3000 x 2000 picture");
    assert.ok(images["p3/dial"].length < 300_000, `what the dial is sent stays small (${images["p3/dial"].length} characters)`);
  });
  await step("a photo stored on its side is shown upright", async () => {
    settle("p3/dial", { picture: file("turned.jpg", Buffer.from(JPEG_TURNED, "base64")) });
    // stored 60 x 40, shown 40 x 60: what was left to right (red) now goes top to bottom, and
    // what was top to bottom (green) goes right to left
    const turned = () => {
      const at = behind("p3/dial")?.at;
      return at && at(120, 20)[0] < 90 && at(120, 220)[0] > 165 && at(20, 120)[1] > 200 && at(220, 120)[1] < 55;
    };
    await until(turned, `the turned JPEG to stand upright; the dial has ${JSON.stringify(behind("p3/dial"))}`, 5000);
  });
  await step("a JPEG of a kind the plugin can't read goes as it is, when it is small", async () => {
    // the same JPEG, its header saying it is packed with arithmetic coding
    const odd = Buffer.from(JPEG, "base64");
    odd[odd.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc9;
    settle("p3/dial", { picture: file("odd.jpg", odd) });
    await sits("p3/dial", { kind: "jpeg", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "an arithmetic-coded JPEG");
  });
  await step("a JPEG in CMYK colours is not shown: the dial says to save it as RGB", async () => {
    settle("p3/dial", { picture: file("cmyk.jpg", Buffer.from(JPEG_CMYK, "base64")) });
    await shows("p3/dial", "CMYK", "CMYK", "RGB");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 7000);
    assert.equal(behind("p3/dial"), null);
  });
  await step("the picture is darkened as much as asked", async () => {
    settle("p3/dial", { picture: join(scratch, "wide.png"), darken: "none" });
    await sits("p3/dial", { width: 360, dark: 0 }, "not darkened");
    settle("p3/dial", { darken: "strong" });
    await sits("p3/dial", { dark: 0.7 }, "darkened a lot");
    settle("p3/dial", { darken: "medium" });
    await sits("p3/dial", { dark: 0.5 }, "back to medium");
  });
  await step("a file too big is not read: the dial says why and shows the plain face", async () => {
    settle("p3/dial", { picture: file("huge.png", Buffer.concat([png(300, 200), Buffer.alloc(26 * 1024 * 1024)])) });
    await shows("p3/dial", "too big", "picture", "MB;", "25");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 7000);
    assert.equal(behind("p3/dial"), null);
  });
  await step("a WebP is not shrunk, so a big one is not taken", async () => {
    settle("p3/dial", { picture: file("big.webp", Buffer.concat([Buffer.from(WEBP, "base64"), Buffer.alloc(600 * 1024)])) });
    await shows("p3/dial", "too big for a WebP", "KB;", "WebP", "500");
    assert.equal(behind("p3/dial"), null);
  });
  await step("a file that is no picture, too many pixels, or no file at all: said, and not shown", async () => {
    settle("p3/dial", { picture: file("notes.png", Buffer.from("just some words, named like a picture")) });
    await shows("p3/dial", "not a picture", "not", "PNG,", "JPEG");
    settle("p3/dial", { picture: file("poster.png", blank(8000, 6000)) });
    await shows("p3/dial", "too many pixels", "many", "pixels", "8000");
    settle("p3/dial", { picture: join(scratch, "gone.png") });
    await shows("p3/dial", "no such file", "was", "found");
    settle("p3/dial", { picture: "wide.png" });
    await shows("p3/dial", "not a full path", "needs", "full", "path");
    assert.equal(behind("p3/dial"), null);
  });
  await step("the picture's path is a plain text setting, taken with quotes around it or from the home folder", async () => {
    const setting = manifest.actions.find((a) => a.id === "dial").params.find((p) => p.key === "picture");
    assert.equal(setting.type, "text", "not HubDeck's app picker");
    assert.match(setting.help, /full path|\/home\//);
    settle("p3/dial", { picture: `  '${join(scratch, "tall.png")}' ` });
    await sits("p3/dial", { kind: "png", width: 240, height: 960 }, "a path in single quotes");
    settle("p3/dial", { picture: `"${join(scratch, "wide.png")}"` });
    await sits("p3/dial", { kind: "png", width: 360 }, "a path in double quotes");
    // the plugin's home folder is the test's scratch folder
    settle("p3/dial", { picture: "~/tall.png" });
    await sits("p3/dial", { kind: "png", width: 240, height: 960 }, "a path from the home folder");
  });
  await step("turning zooms the picture when the settings say so, and it is remembered", async () => {
    settle("p3/dial", { picture: join(scratch, "wide.png"), adjust: "zoom" });
    await sits("p3/dial", { width: 360 }, "the picture again");
    turn("p3/dial", 4);
    await shows("p3/dial", "zoomed", "Zoom 120%");
    // not darkened while it is set up; 360 x 240 at 120 %
    await sits("p3/dial", { x: -96, y: -24, width: 432, height: 288, dark: 0 }, "zoomed by four ticks");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 3000);
    await sits("p3/dial", { width: 432, dark: 0.5 }, "the clock over the zoomed picture");
    turn("p3/dial", -100);
    await shows("p3/dial", "zoomed all the way out", "Zoom 100%");
    turn("p3/dial", 100);
    await shows("p3/dial", "zoomed all the way in", "Zoom 400%");
    turn("p3/dial", -56);
    await shows("p3/dial", "zoomed back", "Zoom 120%");
    await until(() => existsSync(join(scratch, "pictures.json")) && JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[join(scratch, "wide.png")]?.zoom === 120, "the zoom to be saved");
  });
  await step("turning moves the picture, as far as it has room", async () => {
    settle("p3/dial", { adjust: "x" });
    turn("p3/dial", 5);
    await shows("p3/dial", "moved right", "Right 20");
    // 192 to spare across: the middle is -96, a fifth of the way right of it is -76.8
    await sits("p3/dial", { x: -76.8, y: -24, width: 432 }, "moved right by five ticks");
    turn("p3/dial", -100);
    await shows("p3/dial", "moved all the way left", "Left 100");
    await sits("p3/dial", { x: -192 }, "its right edge at the screen's");
    turn("p3/dial", 25);
    await shows("p3/dial", "back in the middle", "Middle");
    settle("p3/dial", { adjust: "y" });
    turn("p3/dial", -5);
    await shows("p3/dial", "moved up", "Up 20");
    await sits("p3/dial", { x: -96, y: -28.8 }, "moved up by five ticks");
    // the JPEG is as wide as the screen takes: no room up or down until it is zoomed
    settle("p3/dial", { picture: join(scratch, "small.jpg") });
    await sits("p3/dial", { fitted: true, width: 360 }, "the JPEG, not zoomed");
    turn("p3/dial", 3);
    await shows("p3/dial", "nowhere to go", "Zoom in to move");
  });
  await step("with no picture there is nothing to set up, and turning does its job again once set back", async () => {
    settle("p3/dial", { picture: "", adjust: "zoom" });
    turn("p3/dial", 1);
    await shows("p3/dial", "nothing named", "Name a picture in", "settings first");
    settle("p3/dial", { picture: join(scratch, "wide.png"), adjust: "off" });
    await sits("p3/dial", { x: -96, y: -28.8, width: 432 }, "the picture as it was set up");
    turn("p3/dial", 1);
    await shows("p3/dial", "the next face", "Weather");
  });
  await step("a picture that changed on the disk is read again", async () => {
    turn("p3/dial", -1);
    await sits("p3/dial", { width: 432 }, "the clock face again");
    await sleep(30); // a later date on the file
    file("wide.png", png(200, 200));
    // square now: 240 x 240 at 120 %
    await sits("p3/dial", { x: -24, y: -28.8, width: 288, height: 288 }, "the new picture, still a fifth of the way up");
  });
  // ---- a moving picture ----
  await step("a GIF that moves plays behind the clock, as fast as its file says", async () => {
    // five pictures, each for 0.4 s: a round takes two seconds
    settle("p3/dial", { picture: file("moves.gif", gif(160, 120, 5, 40)), motion: "yes", adjust: "off" });
    // 160 x 120 fills 240 x 240 at 320 x 240: 40 cut off each side
    await sits("p3/dial", { kind: "png", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a GIF");
    assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
    const changes = (await watch("p3/dial", 3300)).slice(1); // the first is what was already there
    assert.ok(changes.length >= 6, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 5, `each picture in its turn: ${JSON.stringify(changes)}`);
    const round = changes[5][0] - changes[0][0];
    assert.ok(Math.abs(round - 2000) <= 120, `a round takes two seconds (${round} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF of six pictures in 0.72 s shows all six in that time", async () => {
    // each for 0.12 s: off the dial's own 0.2 s look, so it has a clock of its own
    settle("p3/dial", { picture: file("six.gif", gif(120, 120, 6, 12)) });
    await sits("p3/dial", { fitted: true, x: 0, y: 0, width: 240, height: 240 }, "a short GIF");
    const changes = (await watch("p3/dial", 2600)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 6, `each picture in its turn: ${JSON.stringify(changes)}`);
    // two rounds, to tell 0.72 s from 0.8
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1440) <= 70, `two rounds take 1.44 s (${rounds} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF faster than ten pictures a second keeps its pace: pictures are left out", async () => {
    // twelve pictures in 0.6 s; the dial shows six in that time: every second one
    settle("p3/dial", { picture: file("fast.gif", gif(120, 120, 12, 5)) });
    await until(() => shownOf("p3/dial") % 2 === 0 && shownOf("p3/dial") > 5, "the quick GIF", 3000);
    const changes = (await watch("p3/dial", 2100)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 2) % 12, `every second picture: ${JSON.stringify(changes)}`);
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1200) <= 70, `two rounds take 1.2 s (${rounds} ms): ${JSON.stringify(changes)}`);
  });
  await step("with motion off a GIF stands still at its first picture", async () => {
    settle("p3/dial", { picture: join(scratch, "moves.gif"), motion: "no" });
    await until(() => shownOf("p3/dial") === 0 && sitsNow("p3/dial", { width: 320 }), "the first picture", 3000);
    assert.deepEqual((await watch("p3/dial", 900)).slice(1), [], "nothing moves");
  });
  await step("a moving picture stands still while it is zoomed, then moves on where it was put", async () => {
    settle("p3/dial", { motion: "yes", adjust: "zoom" });
    await until(() => shownOf("p3/dial") > 0, "the GIF to move again", 3000);
    turn("p3/dial", 4);
    await shows("p3/dial", "zoomed", "Zoom 120%");
    // 320 x 240 at 120 %, not darkened, and the first picture
    await sits("p3/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
    assert.equal(shownOf("p3/dial"), 0, "the first picture while it is set up");
    await until(() => shownOf("p3/dial") > 0 && sitsNow("p3/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), `the zoomed GIF to move behind the clock; the dial has ${JSON.stringify(behind("p3/dial"))}`, 6000);
    const changes = (await watch("p3/dial", 1300)).slice(1);
    assert.ok(changes.length >= 2 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 5), `each picture in its turn: ${JSON.stringify(changes)}`);
    assert.ok(sitsNow("p3/dial", { width: 384 }), "still zoomed");
    settle("p3/dial", { adjust: "off", motion: "no" });
  });
  if (!FFMPEG) console.log("SKIPPED: the steps that play a video (there is no ffmpeg here)");
  else {
    await step("an MP4 video plays behind the clock: ten pictures a second, round and round", async () => {
      // eight pictures, ten a second: a round takes 0.8 s
      const mp4 = video("moves.mp4", 160, 120, 8, 10, H264);
      // what is behind the clock from now on: [its kind, how wide the whole picture sits]
      const kinds = [];
      watched["p3/dial"] = () => {
        const now = behind("p3/dial");
        if (now && (now.kind !== kinds.at(-1)?.[0] || Math.round(now.width) !== kinds.at(-1)?.[1])) kinds.push([now.kind, Math.round(now.width)]);
      };
      settle("p3/dial", { picture: mp4, motion: "yes", adjust: "off" });
      // 160 x 120 fills 240 x 240 at 320 x 240, as a picture of that shape does; ffmpeg cut the squares, as JPEG files
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a video");
      delete watched["p3/dial"];
      // its first picture came first, cut here as a still picture is, while ffmpeg was cutting the squares
      assert.deepEqual(kinds.slice(-2), [["png", 320], ["jpeg", 320]], `what the dial showed on the way: ${JSON.stringify(kinds)}`);
      assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
      const changes = (await watch("p3/dial", 2300)).slice(1); // the first is what was already there
      assert.ok(changes.length >= 17, `the picture changes: ${JSON.stringify(changes)}`);
      for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 8, `each picture in its turn: ${JSON.stringify(changes)}`);
      const rounds = changes[16][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 1600) <= 70, `two rounds take 1.6 s (${rounds} ms): ${JSON.stringify(changes)}`);
    });
    await step("a WebM plays too; of a video with thirty pictures a second every third is shown; a video may be a big file", async () => {
      // of another shape than the MP4 before it, to tell the two apart
      settle("p3/dial", { picture: video("moves.webm", 200, 120, 6, 10, VP8) });
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -80, y: 0, width: 400, height: 240 }, "a WebM");
      let changes = (await watch("p3/dial", 1500)).slice(1);
      assert.ok(changes.length >= 10 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 6), `each picture in its turn: ${JSON.stringify(changes)}`);
      // twelve pictures in 0.4 s: the dial shows four in that time
      settle("p3/dial", { picture: video("fast.webm", 120, 120, 12, 30, VP9) });
      await until(() => sitsNow("p3/dial", { kind: "jpeg", width: 240 }) && shownOf("p3/dial") > 2, "the quick video", 5000);
      changes = (await watch("p3/dial", 1500)).slice(1);
      assert.ok(changes.length >= 9 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 3) % 12), `every third picture: ${JSON.stringify(changes)}`);
      const rounds = changes[8][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 800) <= 70, `two rounds take 0.8 s (${rounds} ms): ${JSON.stringify(changes)}`);
      // 26 MB, more than a picture may be: the same video with nothing after it (an MP4 "free" part)
      const padding = Buffer.alloc(26 * 1024 * 1024);
      padding.writeUInt32BE(padding.length, 0);
      padding.write("free", 4, "latin1");
      settle("p3/dial", { picture: file("big.mp4", Buffer.concat([readFileSync(join(scratch, "moves.mp4")), padding])) });
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240 }, "a big video");
      await until(() => shownOf("p3/dial") > 0, "the big video to move", 3000);
    });
    await step("with motion off a video stands still at its first picture; zoomed, it moves on where it was put", async () => {
      settle("p3/dial", { picture: join(scratch, "moves.mp4"), motion: "no" });
      await until(() => shownOf("p3/dial") === 0 && sitsNow("p3/dial", { kind: "jpeg", width: 320 }), "the first picture", 3000);
      assert.deepEqual((await watch("p3/dial", 900)).slice(1), [], "nothing moves");
      settle("p3/dial", { motion: "yes", adjust: "zoom" });
      await until(() => shownOf("p3/dial") > 0, "the video to move again", 3000);
      turn("p3/dial", 4);
      await shows("p3/dial", "zoomed", "Zoom 120%");
      // 320 x 240 at 120 %, not darkened, and the first picture: cut here, out of what ffmpeg gave of it
      await sits("p3/dial", { kind: "png", x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
      assert.equal(shownOf("p3/dial"), 0, "the first picture while it is set up");
      await until(() => shownOf("p3/dial") > 0 && sitsNow("p3/dial", { kind: "jpeg", x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), () => `the zoomed video to move behind the clock; the dial has ${JSON.stringify(behind("p3/dial"))}`, 6000);
      const changes = (await watch("p3/dial", 1300)).slice(1);
      assert.ok(changes.length >= 8 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 8), `each picture in its turn: ${JSON.stringify(changes)}`);
      assert.ok(sitsNow("p3/dial", { width: 384 }), "still zoomed");
      settle("p3/dial", { adjust: "off", motion: "no" });
    });
    await step("a video: its colours are right, a long one is cut at 20 s, one picture is a still, one on its side stands upright", async () => {
      const videos = require("../video.js");
      const load = async (path, framing) => videos.load(path, await videos.formatOf(path), framing);
      const ffmpeg = (args, input) => {
        const ran = spawnSync("ffmpeg", ["-v", "error", ...args], { input, maxBuffer: 1 << 28 });
        assert.equal(ran.status, 0, `ffmpeg ${args.join(" ")}: ${ran.stderr}`);
        return ran.stdout;
      };
      const near = (got, want, by, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= by), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
      // what kind of file it is, by its first bytes
      assert.deepEqual([await videos.formatOf(join(scratch, "moves.mp4")), await videos.formatOf(join(scratch, "moves.webm")), await videos.formatOf(join(scratch, "moves.gif"))], ["mov", "matroska", null]);
      // a phone's HEIC photo starts as an MP4 does: it is no video
      const starts = (kind) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(kind), Buffer.alloc(16)]);
      assert.deepEqual([videos.format(starts("ftypheic")), videos.format(starts("ftypavif")), videos.format(starts("ftypmp42")), videos.format(starts("ftypqt  ")), videos.format(Buffer.alloc(3))], [null, null, "mov", "mov", null]);

      // strong colours, stored as HD video stores them (BT.709): read as SD video (BT.601), red and green would be up to 30 off
      const bright = await load(video("bright.mp4", 160, 120, 3, 10, H264, { blue: (i) => 30 + 90 * i }));
      assert.deepEqual([bright.pixels.width, bright.pixels.height, bright.pixels.channels, bright.moving.frames.length, bright.moving.lasts, bright.moving.mime, bright.moving.cut], [160, 120, 3, 3, [100, 100, 100], "image/jpeg", false]);
      const first = (x, y) => [...bright.pixels.data.subarray((y * 160 + x) * 3, (y * 160 + x) * 3 + 3)];
      for (const [x, y] of [[5, 4], [154, 4], [5, 116], [154, 116], [84, 64]]) near(first(x, y), [stepped(x, 160), stepped(y, 120), 30], 5, `the first picture's colour at ${x}, ${y}`);
      bright.moving.frames.forEach((frame, i) => {
        // the dial's square is the middle 120 of the 160 across, at twice the size
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [10, 232], [229, 232], [129, 128]]) near(at(x, y), [stepped(20 + x / 2, 160), stepped(y / 2, 120), 30 + 90 * i], 7, `the colour of square ${i} at ${x}, ${y}`);
      });
      // the squares as ffmpeg itself reads them back, not only as the plugin's own reader does
      const all = Buffer.concat(bright.moving.frames.map((f) => Buffer.from(f, "base64")));
      const back = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], all);
      assert.equal(back.length, 3 * 240 * 240 * 3, "three whole squares of 240 x 240");
      bright.moving.frames.forEach((frame, i) => {
        const one = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], Buffer.from(frame, "base64"));
        assert.ok(one.equals(back.subarray(i * 172800, (i + 1) * 172800)), `square ${i} is a whole JPEG file of its own`);
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [129, 128], [10, 232], [229, 232]]) near(at(x, y), [...one.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)], 4, `square ${i} at ${x}, ${y}, read by both`);
      });
      assert.deepEqual(videos.jpegs(all).length, 3);
      assert.deepEqual([videos.jpegs(all.subarray(0, all.length - 5)).length, videos.jpegs(all, 2).length, videos.jpegs(Buffer.from("no pictures")).length], [2, 2, 0], "a file cut short, more than wanted, none");

      // 22 seconds: the first 20, in 200 pictures
      const long = await load(video("long.mp4", 32, 32, 220, 10, H264, { blue: (i) => i }));
      assert.deepEqual([long.moving.frames.length, long.moving.cut, long.moving.lasts.every((ms) => ms === 100)], [200, true, true], "the first 20 s of it");
      near([jpegPixelsOf(Buffer.from(long.moving.frames[199], "base64"))(120, 120)[2]], [199], 6, "the last of them is the video's 200th picture");
      // one picture: a still
      const one = await load(video("one.mp4", 160, 120, 1, 10, H264));
      assert.deepEqual([one.pixels?.width, one.pixels?.height, one.moving, one.why], [160, 120, undefined, undefined], "one picture: a still");
      // a big one is kept no bigger than a picture is: its shorter side 960
      const big = await load(video("big.webm", 2560, 1440, 2, 10, VP8));
      assert.deepEqual([big.pixels.width, big.pixels.height, big.moving.frames.length], [1707, 960, 2], "2560 x 1440 is kept at 1707 x 960");
      // filmed with the phone upright: stored on its side with a note to show it turned; ffmpeg turns it
      ffmpeg(["-y", "-display_rotation", "90", "-i", join(scratch, "moves.mp4"), "-c", "copy", join(scratch, "turned.mp4")]);
      const turned = await load(join(scratch, "turned.mp4"));
      assert.deepEqual([turned.pixels.width, turned.pixels.height, turned.moving.frames.length], [120, 160, 8], "160 x 120 turned a quarter is 120 x 160");
      const side = (x, y) => [...turned.pixels.data.subarray((y * 120 + x) * 3, (y * 120 + x) * 3 + 2)];
      // red grew from left to right and green from top to bottom: now one of them runs down the picture and the other across
      assert.ok(Math.abs(side(60, 155)[0] - side(60, 5)[0]) > 180 && Math.abs(side(115, 80)[1] - side(5, 80)[1]) > 180, `turned: ${JSON.stringify([side(60, 10), side(60, 150), side(10, 80), side(110, 80)])}`);
      // pixels twice as wide as high: 80 x 120 of them show as 160 x 120
      const wide = await load(video("wide.mp4", 80, 120, 2, 10, [...H264.slice(0, 1), `${H264[1]},setsar=2`, ...H264.slice(2)]));
      assert.deepEqual([wide.pixels.width, wide.pixels.height], [160, 120], "pixels that are not square");
      const across = jpegPixelsOf(Buffer.from(wide.moving.frames[0], "base64"));
      // each of its pixels is two of the dial's across (as a 160 x 120 picture's are) and two down
      near([across(9, 128)[0], across(229, 128)[0], across(129, 8)[1], across(129, 232)[1]], [stepped(20 + 9 / 2, 160), stepped(20 + 229 / 2, 160), stepped(4, 120), stepped(116, 120)], 7, "the dial shows the middle three quarters of it, as of any picture of that shape");
      // a name ffmpeg could take for something else than a file
      const odd = await load(file("-i odd %03d: 'name' \"x\".mp4", readFileSync(join(scratch, "moves.mp4"))));
      assert.equal(odd.moving?.frames.length, 8, `a file with an odd name: ${JSON.stringify([odd.why, odd.note])}`);
      // zoomed in all the way and moved as far right as it goes, which shows its left end: 30 of
      // its pixels each way, at eight times the size, from 0 across and 45 down; and as far left
      for (const [x, from] of [[100, 0], [-100, 130]]) {
        const zoomed = jpegPixelsOf(Buffer.from((await load(join(scratch, "bright.mp4"), { zoom: 4, x, y: 0 })).moving.frames[0], "base64"));
        near([zoomed(20, 124)[0], zoomed(220, 124)[0], zoomed(124, 20)[1], zoomed(124, 220)[1]], [stepped(from + 20 / 8, 160), stepped(from + 220 / 8, 160), stepped(45 + 20 / 8, 120), stepped(45 + 220 / 8, 120)], 7, `zoomed and moved to ${x}`);
      }

      // a WebM that breaks off: the pictures that are whole play; an MP4 that does is not read at all (what says how to read it is at its end)
      const whole = readFileSync(join(scratch, "moves.webm"));
      const short = await load(file("short.webm", whole.subarray(0, Math.round(whole.length * 0.6))));
      assert.ok(short.moving?.frames.length >= 2 && short.moving.frames.length < 6, `a WebM cut short: ${JSON.stringify([short.why, short.note, short.moving?.frames.length])}`);
      const mp4 = readFileSync(join(scratch, "moves.mp4"));
      const broken = await load(file("short.mp4", mp4.subarray(0, Math.round(mp4.length * 0.6))));
      assert.deepEqual([broken.why, broken.pixels, typeof broken.note], ["is a video ffmpeg can't read", undefined, "string"], "an MP4 cut short");
      assert.ok(!broken.note.includes(scratch), `the note names no file: ${broken.note}`);

      // on a computer without ffmpeg, and with one that never ends: said, and nothing is left running
      const elsewhere = (path, limits) => {
        const script = `const v = require(${JSON.stringify(join(root, "video.js"))}); Object.assign(v.limits, ${JSON.stringify(limits)}); v.load(${JSON.stringify(join(scratch, "moves.mp4"))}, "mov").then((got) => console.log(JSON.stringify({ ...got, pixels: got.pixels && [got.pixels.width, got.pixels.height] })));`;
        const ran = spawnSync(process.execPath, ["-e", script], { env: { PATH: path }, encoding: "utf8" });
        assert.equal(ran.status, 0, ran.stderr);
        return JSON.parse(ran.stdout);
      };
      const empty = mkdtempSync(join(tmpdir(), "kdc-none-"));
      assert.deepEqual(elsewhere(empty, {}), { why: "is a video; ffmpeg is needed to play it", note: "missing", again: "missing" });
      writeFileSync(join(empty, "ffmpeg"), `#!/bin/sh\necho $$ > ${JSON.stringify(join(empty, "pid"))}\nexec sleep 60\n`, { mode: 0o755 });
      const began = Date.now();
      assert.deepEqual(elsewhere(`${empty}:/usr/bin:/bin`, { first: 400, squares: 400 }), { why: "took too long to read", note: "slow", again: "slow" });
      assert.ok(Date.now() - began < 3000, "it was not waited for");
      assert.ok(!existsSync(`/proc/${readFileSync(join(empty, "pid"), "utf8").trim()}`), "the ffmpeg that took too long was stopped");
      // one that gives the first picture and then never ends: the video stands still, and why is said
      writeFileSync(join(empty, "ffmpeg"), `#!/bin/sh\ncase "$*" in *mjpeg*) echo $$ > ${JSON.stringify(join(empty, "pid"))}; exec sleep 60;; esac\nPATH=/usr/bin:/bin exec ffmpeg "$@"\n`, { mode: 0o755 });
      assert.deepEqual(elsewhere(`${empty}:/usr/bin:/bin`, { squares: 400 }), { pixels: [160, 120], note: "it stands still: slow", remark: "is a video that took too long to read: it stands still", again: "slow" });
      assert.ok(!existsSync(`/proc/${readFileSync(join(empty, "pid"), "utf8").trim()}`), "that ffmpeg was stopped too");
    });
    await step("a video too heavy to read in time stands still at its first picture, and the dial says why", async () => {
      // the bench's ffmpeg (test/bin) never ends cutting the squares of a video of this name; the bench has the plugin wait 2.5 s
      settle("p3/dial", { picture: file("slow.mp4", readFileSync(join(scratch, "moves.mp4"))), motion: "yes" });
      await sits("p3/dial", { kind: "png", x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "the first picture, meanwhile");
      await shows("p3/dial", "a slow video", "The picture is a video", "took too long", "stands still");
      // the notice goes; the first picture stays, and nothing moves
      await until(() => sitsNow("p3/dial", { kind: "png", width: 320 }) && shownOf("p3/dial") === 0 && />\d\d:\d\d</.test(images["p3/dial"]), "the clock over the first picture again", 8000);
      const kinds = new Set();
      watched["p3/dial"] = () => kinds.add(`${behind("p3/dial")?.kind} ${shownOf("p3/dial")}`);
      await sleep(4500); // long enough for the file to be looked at again: it is not read again
      delete watched["p3/dial"];
      assert.deepEqual([...kinds], ["png 0"], "it stands still, and is not said again");
      assert.equal(spawnSync("pgrep", ["-f", "sleep 60"]).stdout.toString().trim(), "", "the ffmpeg that took too long was stopped");
    });
    await step("a file that only starts like a video is said, and not shown", async () => {
      settle("p3/dial", { picture: file("not.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(4000, 7)])), motion: "yes" });
      await shows("p3/dial", "no video", "The picture is a video", "ffmpeg can", "read");
      await until(() => behind("p3/dial") === null, "no picture behind the clock");
    });
  }
  await step("a GIF: one picture is a still, see-through parts stay, a long one is cut at 20 s, a broken one is said", async () => {
    const pictures = require("../picture.js");
    const kind = (data) => Buffer.from(data, "base64")[25]; // a PNG's kind of pixels: 2 is RGB, 6 is RGBA
    const one = await pictures.load(gif(160, 120, 1, 10));
    assert.deepEqual([one.pixels?.width, one.pixels?.height, one.pixels?.channels, one.moving], [160, 120, 3, undefined], "one picture: a still");
    const two = await pictures.load(gif(160, 120, 2, 50));
    assert.deepEqual([two.moving.frames.length, two.moving.lasts, kind(two.moving.frames[0])], [2, [500, 500], 2], "two pictures, half a second each");
    const clear = await pictures.load(gif(120, 120, 2, 50, { clear: true }));
    assert.deepEqual([clear.pixels.channels, kind(clear.moving.frames[0])], [4, 6], "see-through parts are kept");
    // zoomed in all the way, the dial shows the middle of the picture: nothing see-through there
    assert.equal(kind((await pictures.load(gif(120, 120, 2, 50, { clear: true }), { zoom: 4, x: 0, y: 0 })).moving.frames[0]), 2);
    const long = pictures.paced(Array(300).fill(100)); // half a minute
    assert.deepEqual([long.shown.length, long.shown.at(-1), long.lasts.at(-1), long.cut], [200, 199, 100, true], "the first 20 s of it");
    assert.deepEqual(pictures.paced(Array(6).fill(120)), { shown: [0, 1, 2, 3, 4, 5], lasts: Array(6).fill(120), cut: false }, "0.12 s each: all of them, as long as the file says");
    // 25 a second: every third, 0.12 s each; the last stays until the round's end, which keeps its second
    assert.deepEqual(pictures.paced(Array(25).fill(40)), { shown: [0, 3, 6, 9, 12, 15, 18, 21], lasts: [120, 120, 120, 120, 120, 120, 120, 160], cut: false });
    // a picture that stays long is not left out for one that flashes by just before it
    assert.deepEqual(pictures.paced([500, 20, 20, 20, 500, 30]), { shown: [0, 1, 4], lasts: [500, 100, 490], cut: false });
    assert.deepEqual(pictures.paced([20, 20]), { shown: [0, 1], lasts: [100, 100], cut: false }, "two pictures quicker than the dial still take turns");
    // the file ends inside its third picture: the two that are whole play
    const whole = gif(160, 120, 3, 50);
    const short = await pictures.load(whole.subarray(0, whole.length - 2000));
    assert.equal(short.moving?.frames.length, 2, "a GIF cut short plays the pictures that are whole");
    // inside its first picture: what there is of it, as a still; before any pixels: nothing to show
    const part = await pictures.load(whole.subarray(0, 900));
    assert.deepEqual([part.why, part.pixels?.width, part.moving], [undefined, 160, undefined], "a GIF cut short inside its first picture");
    assert.match((await pictures.load(whole.subarray(0, 400))).why, /can't be read \(no picture in it\)/);
    assert.match((await pictures.load(Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0xa0, 0x0f, 0xb8, 0x0b, 0, 0, 0])]))).why, /too many pixels \(4000 x 3000\)/);
    // on the dial: said, and not shown
    settle("p3/dial", { picture: file("broken.gif", whole.subarray(0, 400)) });
    await shows("p3/dial", "a broken GIF", "The picture can", "read (no picture in it)");
    toHubDeck({ event: "willDisappear", action: "dial", context: "p3/dial" });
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
  await step("the debug log is written only when it is switched on", () => {
    assert.equal(existsSync(join(scratch, "debug.log")), process.env.KDC_DEBUG === "1");
  });
  if (process.env.KDC_DEBUG !== "1") {
    await step("a file named debug.txt switches the debug log on while the plugin runs, and deleting it switches it off", async () => {
      const log = () => (existsSync(join(scratch, "debug.log")) ? readFileSync(join(scratch, "debug.log"), "utf8") : "");
      file("debug.txt", "");
      await until(() => log().includes(`debug log switched on: version ${manifest.version}`), "the debug log to start", 5000);
      assert.ok(logs.some((l) => l.includes("debug log switched on")), "said in HubDeck's log too");
      // what became of a picture read before the log was on is said now
      assert.match(log(), /background picture, read earlier: not shown: it can't be read \(no picture in it\)/);
      press("keys.3");
      await until(() => log().includes("received keyUp"), "what HubDeck sends to be written down");
      unlinkSync(join(scratch, "debug.txt"));
      await until(() => log().includes("debug log switched off"), "the debug log to stop", 5000);
      const written = log();
      press("keys.3");
      await sleep(400);
      assert.equal(log(), written, "nothing more is written");
      // a file named just "debug" does the same
      file("debug", "");
      await until(() => log().split("debug log switched on").length === 3, "the debug log to start again", 5000);
    });
    await step("the debug log notes the plugin's memory and HubDeck's when it starts, and again every while", async () => {
      const log = () => readFileSync(join(scratch, "debug.log"), "utf8").split("debug log switched on").at(-1);
      const notes = () => [...log().matchAll(/ memory: (.*)/g)].map((m) => m[1]);
      // the fake HubDeck started the plugin, so it is what the plugin takes for HubDeck; it starts one more program here
      const other = spawn("node", ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      try {
        await until(() => notes().length >= 3, () => `three notes of the memory; the log has ${JSON.stringify(notes())}`, 9000);
        const kb = (pid, key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]);
        const near = (said, kbNow, what) => assert.ok(Math.abs(said - kbNow / 1024) <= Math.max(3, 0.2 * said), `${what}: the log says ${said} MB, /proc says ${Math.round(kbNow / 1024)} MB`);
        const note = /^plugin (\d+) MB \(most (\d+) MB; heap (\d+) MB\), ([\d.]+)% of a core; HubDeck \(node, pid (\d+)\) (\d+) MB \(most (\d+) MB\), ([\d.]+)% of a core; other programs it started: (\d+), (\d+) MB; in the last (\d+) s: (\d+) pictures sent \((\d+) MB\); a moving picture is not playing; the plugin has run for \d+ (s|min)$/;
        for (const n of notes()) assert.match(n, note);
        // the first of them counts from the note before, made when the log was last on, a few seconds ago
        const since = Number(note.exec(notes()[0])[11]);
        assert.ok(since >= 2 && since <= 8, `what the first note counts from: ${notes()[0]}`);
        const times = [...log().matchAll(/^(\S+) memory: /gm)].map((m) => Date.parse(m[1]));
        assert.ok(times.every((t, i) => !i || t - times[i - 1] >= 1500), `no two notes right after each other: ${JSON.stringify(times.map((t) => t - times[0]))}`);
        const [, mine, most, heap, , pid, hub, hubMost, , others, othersMb, every, pictures] = note.exec(notes().at(-1)).map(Number);
        near(mine, kb(plugin.pid, "VmRSS"), "the plugin's memory");
        near(most, kb(plugin.pid, "VmHWM"), "the most the plugin held");
        assert.ok(heap > 0 && heap < mine && most >= mine, `the plugin's figures fit each other: ${notes().at(-1)}`);
        assert.equal(pid, process.pid, "HubDeck is the program that started the plugin");
        near(hub, kb(process.pid, "VmRSS"), "HubDeck's memory");
        near(hubMost, kb(process.pid, "VmHWM"), "the most HubDeck held");
        // the one program started here; what the plugin itself started (busctl) is not HubDeck's
        const started = (by) => readFileSync(`/proc/${by}/task/${by}/children`, "utf8").trim().split(" ").filter(Boolean);
        assert.ok(started(plugin.pid).length >= 1, "the plugin has a program of its own running");
        assert.equal(others, 1, `the other programs: ${notes().at(-1)}`);
        near(othersMb, kb(other.pid, "VmRSS"), "the other program's memory");
        assert.equal(every, 2, "the time between two notes, as the bench set it");
        // the clock's ring counts seconds on three dials: a few pictures in two seconds, not hundreds
        assert.ok(pictures >= 2 && pictures <= 60, `pictures sent between two notes: ${notes().at(-1)}`);
      } finally {
        other.kill();
      }
    });
  }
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
