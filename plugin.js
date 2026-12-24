// HubDeck plugin for KDE Connect: ring the phone, its battery, incoming calls, its clipboard,
// its notifications and quick texts, on deck keys; and the Phone dial (see below).
//
// Talks to the KDE Connect daemon (kdeconnectd) over the D-Bus session bus with `busctl`, and sends
// texts with `kdeconnect-cli`. Needs Node 22 or later; no packages. See README.md.

"use strict";

const { execFile, spawn } = require("node:child_process");
const { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { readFile, stat } = require("node:fs/promises");
const { homedir } = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { isDeepStrictEqual } = require("node:util");
const { Worker } = require("node:worker_threads");
const draw = require("./dial.js");
const pictures = require("./picture.js");
const videos = require("./video.js");
const scrolling = require("./scroll.js");

process.on("exit", () => (videos.stop(), scrolling.stop())); // an ffmpeg at work on a video does not outlive the plugin

/** Where away mode, the picked weather places and the pictures' framing are remembered. */
const STATE_DIR = process.env.KDC_STATE_DIR || __dirname;

/**
 * Writes one of these files: whole and beside the old one first, then in its place, so a crash or
 * a full disk leaves the old one, not half of the new. Throws when it can't be written.
 */
function saveState(file, data) {
  const next = `${file}.new`;
  try {
    writeFileSync(next, JSON.stringify(data, null, 2), { flush: true });
    renameSync(next, file);
  } catch (e) {
    rmSync(next, { force: true });
    throw e;
  }
}

// ---------- errors nobody expected ----------
//
// One goes on record where it can be found afterwards, whether the debug log is on or not: in
// HubDeck's log, and with all its details in errors.log next to the remembered places. The plugin
// goes on after it: HubDeck starts a plugin that ended again, but only about five times in a row.

const ERRORS_FILE = path.join(STATE_DIR, "errors.log");
const ERRORS_FILE_MAX = 100_000;
/** The errors on record, so that one that comes back again and again is noted once. */
const wrongs = new Set();
/** True once HubDeck has the plugin: an error before that means it can't start. */
let started = false;

/** `what`: what the plugin was doing. */
function wentWrong(what, e) {
  const why = `${what}: ${e?.message ?? e}`;
  if (wrongs.has(why)) return;
  if (wrongs.size >= 200) wrongs.clear(); // not a list that grows for ever
  wrongs.add(why);
  console.error(`${what}:`, e);
  const line = `${new Date().toISOString()} version ${require("./manifest.json").version}, node ${process.version}: ${what}: ${e?.stack ?? e}\n`;
  try {
    if (existsSync(ERRORS_FILE) && statSync(ERRORS_FILE).size > ERRORS_FILE_MAX) writeFileSync(ERRORS_FILE, "");
    appendFileSync(ERRORS_FILE, line);
  } catch {
    // the folder cannot be written: HubDeck's log still has it
  }
  try {
    const where = /[\w-]+\.c?js:\d+/.exec(e?.stack ?? "")?.[0];
    log(`${why}${where ? ` (${where})` : ""}; more in errors.log in the plugin's folder`);
    debugFile(`${what}: ${e?.stack ?? e}`);
  } catch {
    // the plugin has only begun: there is no connection yet
  }
}

/** Does something nobody waits for: an error in it goes on record and ends nothing else. */
async function go(what, work) {
  try {
    await work();
  } catch (e) {
    wentWrong(what, e);
  }
}

process.on("unhandledRejection", (e) => wentWrong("unexpected error", e));
process.on("uncaughtException", (e) => {
  wentWrong("unexpected error", e);
  if (!started) setTimeout(() => process.exit(1), 200); // HubDeck starts it again; what was said gets there first
});

const SERVICE = "org.kde.kdeconnect";
const ROOT = "/modules/kdeconnect";
const IFACE = "org.kde.kdeconnect.device";
const RINGING_FOR_AT_MOST = 60_000; // KDE Connect does not say when a call is answered elsewhere
const ARMED_FOR = 3_000;
/** Milliseconds by a clock that only goes on: the computer's own can be set back, and what is shown for a moment would stay for as long. */
const steady = () => performance.now();

// ---------- D-Bus through busctl ----------

function run(program, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const done = (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // never err.message: it has the whole command in it, a text and the number it goes to too
      const why = err.killed ? `no answer in ${timeout / 1000} s` : err.code === "ENOENT" ? "not installed" : `ended with ${err.code ?? err.signal}`;
      // `late`: it had no answer in time; `unheard`: that, or it could not be run at all: either
      // says nothing about what was asked; `code`: "ENOENT" when there is no such program, else its exit code
      reject(Object.assign(new Error(stderr.trim() || `${program}: ${why}`), { late: err.killed, unheard: err.killed || typeof err.code === "string", code: err.code }));
    };
    try {
      execFile(program, args, { timeout }, done);
    } catch (e) {
      done(e, "", ""); // no memory for another program, for example
    }
  });
}

/** Calls a method; resolves with the reply's values (an array). KDE Connect is not started for it: who quit it wants it quit. */
async function call(path, iface, member, signature = "", ...args) {
  const sig = signature ? [signature, ...args.map(String)] : [];
  const out = await run("busctl", ["--user", "--json=short", "--auto-start=no", "call", SERVICE, path, iface, member, ...sig]);
  return out.trim() ? JSON.parse(out).data : [];
}

/** Reads properties; resolves with { name: value }. One written "name?" may be missing: an older KDE Connect has it not. Not with busctl's own get-property, which starts KDE Connect whatever it is told. */
async function props(path, iface, ...names) {
  const [all] = await call(path, "org.freedesktop.DBus.Properties", "GetAll", "s", iface);
  const missing = names.find((n) => !n.endsWith("?") && !all[n]);
  if (missing) throw new Error(`no ${missing} there`);
  return Object.fromEntries(names.map((n) => n.replace("?", "")).map((n) => [n, all[n]?.data]));
}

/** Asks the bus itself something. */
async function askBus(member, signature, ...args) {
  const out = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", member, signature, ...args]);
  return JSON.parse(out).data;
}

/** The daemon's own name on the bus, "" when KDE Connect does not run, null when that can't be told. */
async function ownerNow() {
  try {
    return (await askBus("GetNameOwner", "s", SERVICE))[0];
  } catch (e) {
    return typeof e.code === "number" ? "" : null; // the bus answered that nobody has the name
  }
}

const devicePath = (id, plugin = "") => `${ROOT}/devices/${id}${plugin ? "/" + plugin : ""}`;

// ---------- what we know about the phones ----------

/** id -> name of the paired phones that are connected now, phones first (see inOrder). */
let phones = new Map();
/** id -> { battery, ringing, missed, notes } */
const known = new Map();

function phone(id) {
  if (!known.has(id)) known.set(id, { battery: null, network: null, media: null, ringing: null, missed: [], notes: new Map() });
  return known.get(id);
}

/** The phone a control means: by name or id, or the first connected one when blank. A computer paired as well is meant only by its name. */
function resolve(settings) {
  const wanted = String(settings?.phone ?? "").trim().toLowerCase();
  if (!wanted) return [...phones.keys()].find((id) => !COMPUTERS.includes(kinds.get(id))) ?? null;
  for (const [id, name] of phones) if (name.toLowerCase() === wanted || id.toLowerCase() === wanted) return id;
  return null;
}

/** id -> what KDE Connect says the device is: "phone", "tablet", "laptop"... Asked once. */
const kinds = new Map();
/** What is no phone, though KDE Connect may be paired with it. One whose kind can't be read may be a phone. */
const COMPUTERS = ["laptop", "desktop", "tv"];

/** The devices as `phones` keeps them: phones first, then tablets, then what else there is (a paired laptop), each by id. */
async function inOrder(names) {
  const ask = async (id) => kinds.set(id, (await call(devicePath(id), "org.freedesktop.DBus.Properties", "Get", "ss", IFACE, "type"))[0].data);
  await Promise.allSettled(Object.keys(names).filter((id) => !kinds.has(id)).map(ask)); // one that can't be read comes with the rest
  const rank = (id) => ({ phone: 0, tablet: 1 })[kinds.get(id)] ?? 2;
  return new Map(Object.entries(names).sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1)));
}

/** How long signals that come while their job runs are gathered, before it runs once more for all of them. */
const GATHER = 150;

/** `job`, made to run at once when it is asked for, but never twice at a time: asked for while it runs, it runs once more after that. */
function oneAtATime(job) {
  let [busy, again] = [false, false];
  return async () => {
    again = true;
    if (busy) return;
    busy = true;
    while (again) {
      again = false;
      await job().catch((e) => logOnce(`phones: ${e.message}`));
      if (again) await new Promise((r) => setTimeout(r, GATHER));
    }
    busy = false;
  };
}

/** Looks up the phones and what is known about each. */
const refreshPhones = oneAtATime(lookAtPhones);
/** The phones are looked at this often, in case a change went unannounced... */
const LOOK_EVERY = 60_000;
/** ...but sooner after a look KDE Connect did not answer: soon at first, then less often. */
const LOOK_AGAIN = [2_000, 4_000, 8_000, 15_000];
let lookTimer = null;
/** How many looks in a row went without an answer. */
let unanswered = 0;
let firstLook = true;

async function lookAtPhones() {
  clearTimeout(lookTimer);
  // KDE Connect is started if it does not run yet, but only now: a look that did so each minute would bring it back each time it is quit
  if (firstLook) await askBus("StartServiceByName", "su", SERVICE, "0").catch(() => {});
  firstLook = false;
  let answered = true;
  let running = true;
  try {
    const [names] = await call(ROOT, "org.kde.kdeconnect.daemon", "deviceNames", "bb", true, true);
    phones = await inOrder(names ?? {});
    daemonUp = true;
  } catch (e) {
    answered = false;
    daemonUp = false;
    const owner = await ownerNow();
    running = owner !== "" && e.code !== "ENOENT"; // without busctl nothing can be told
    if (!running) awaySeen = false;
    // one slow answer is not the phone leaving: it takes two in a row, or KDE Connect not running
    if (!running || unanswered) {
      if (phones.size) log(`KDE Connect not reachable: ${e.message}`);
      phones = new Map();
    }
  }
  for (const id of known.keys()) if (!phones.has(id)) forgetPhone(id);
  awayCheck();
  // when the first question went without an answer, the others would too: what is known stays
  if (answered) answered = !(await Promise.all([...phones.keys()].map(loadPhone))).includes(false);
  renderAll();
  unanswered = answered || !running ? 0 : unanswered + 1;
  // its start is announced: no need to look for it often
  lookTimer = setTimeout(refreshPhones, unanswered ? LOOK_AGAIN[Math.min(unanswered, LOOK_AGAIN.length) - 1] : LOOK_EVERY);
}

/** Resolves with false when KDE Connect did not answer all of it in time. */
async function loadPhone(id) {
  return !(await Promise.all([loadBattery(id), loadNotes(id), loadNetwork(id), loadMedia(id)])).includes(false);
}

/** "id what" -> which asking gave what is known: a read begun before that one tells old news. */
const taken = new Map();
let askings = 0;

/** Keeps what was read or announced about a phone, unless something that was asked or said later came first. */
function take(id, what, asking, value) {
  const key = `${id} ${what}`;
  if (asking < (taken.get(key) ?? 0)) return;
  taken.set(key, asking);
  phone(id)[what] = value;
}

/** Reads one thing about a phone; null when its plugin is off there. Resolves with false when there was no answer in time: what was known stays. */
async function load(id, what, read) {
  const asking = ++askings;
  try {
    take(id, what, asking, await read());
  } catch (e) {
    if (e.unheard) return false;
    take(id, what, asking, null);
  }
  return true;
}

function loadNetwork(id) {
  return load(id, "network", async () => {
    const p = await props(devicePath(id, "connectivity_report"), `${IFACE}.connectivity_report`, "cellularNetworkType", "cellularNetworkStrength");
    return p.cellularNetworkStrength >= 0 ? { type: p.cellularNetworkType, strength: p.cellularNetworkStrength } : null; // no SIM
  });
}

function loadBattery(id) {
  return load(id, "battery", async () => {
    const p = await props(devicePath(id, "battery"), `${IFACE}.battery`, "charge", "isCharging");
    return { charge: p.charge, charging: p.isCharging };
  });
}

/**
 * What is read of the notifications is read one thing at a time, in the order it was announced: two
 * read at once can be answered the other way round, and the one answered last would pass for the
 * newest; and a list fetched meanwhile would lack the one that has just come.
 */
let noteQueue = Promise.resolve();
function inTurn(job) {
  const done = noteQueue.then(job);
  noteQueue = done.catch(() => {});
  return done;
}

/** "id/noteId" -> { posted }: notifications that were announced and are read in a moment. */
const noteReads = new Map();
/** "id/noteId" of the one being read now; "" once it was taken back: an answer already on its way must not bring it back. */
let reading = "";

/**
 * Reads a notification. `said`: "posted" or "updated" when it was announced just now, "" when it
 * was found in the phone's list. True when the dials are to show it: it is new, or its words are
 * and the phone lets it be dismissed (a copy's progress can't be).
 * Never when it is `silent`. The phone's app (NotificationsPlugin.kt) marks so all it sends again
 * when it connects, however old; all that comes while the phone is unlocked, if it is set to alert
 * only when locked; and the changes of a notification that asks to alert once, but for chats. When
 * a silent one came can't be told, so it has no age.
 */
async function loadNote(id, noteId, said = "") {
  const { notes } = phone(id);
  reading = `${id}/${noteId}`;
  let p = null;
  try {
    p = await props(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "appName", "title", "text", "dismissable", "silent", "isConversation?");
  } catch (e) {
    if (reading) logOnce(`notification ${noteId}: ${e.message}`);
    if (reading && e.unheard) throw e; // no answer in time: what is known of it stays
  }
  if (!reading) return false;
  reading = "";
  const old = notes.get(noteId);
  const news = said === "posted" || (said === "updated" && (old?.title !== p?.title || old?.text !== p?.text));
  if (!p || news || !old) notes.delete(noteId); // re-inserted last: the newest is last
  if (!p) return false;
  // only a chat's text is HTML (KDE Connect 26.04 to 26.12, and its master; before, there were no chats): in any other, "<b>" is what the sender wrote
  const chat = p.isConversation ? draw.chat(p.text, p.title) : null;
  notes.set(noteId, { ...p, chat, at: !news ? (old?.at ?? null) : p.silent ? null : Date.now() });
  return news && !p.silent && (said === "posted" || p.dismissable);
}

/**
 * A notification was posted or updated. An app that updates one many times a second (a download's
 * progress) is read once it pauses, or a few times a second at most, not once per update. KDE
 * Connect's master announces an update twice, which is read once too.
 */
function noteChanged(id, noteId, posted, tries = 0) {
  const key = `${id}/${noteId}`;
  const waiting = noteReads.get(key);
  if (waiting) {
    waiting.posted ||= posted;
    return;
  }
  const read = { posted };
  noteReads.set(key, read);
  const late = (e) => {
    if (e.unheard && tries < 5) setTimeout(noteChanged, 2000, id, noteId, read.posted, tries + 1);
  };
  const job = async () => {
    if (noteReads.get(key) !== read) return; // taken back meanwhile
    noteReads.delete(key);
    if (await loadNote(id, noteId, read.posted ? "posted" : "updated")) dialsOnNew(id, noteId);
    renderAll();
  };
  setTimeout(() => inTurn(job).catch(late), 150);
}

/** Drops a notification that is gone, or all of a phone's, and what is still to be read of it. */
function dropNotes(id, noteId = "") {
  const gone = (key) => (noteId ? key === `${id}/${noteId}` : key.startsWith(`${id}/`));
  if (noteId) phone(id).notes.delete(noteId);
  else phone(id).notes.clear();
  for (const key of noteReads.keys()) if (gone(key)) noteReads.delete(key);
  if (gone(reading)) reading = "";
}

/**
 * The phone left, or the daemon went: its notifications go with no word, and their numbers start
 * from 1 again when it is back. If it rang, the end of that would not be heard either.
 */
function forgetPhone(id) {
  dropNotes(id);
  phone(id).ringing = null;
}

/** The notifications are numbered as they are posted (newId() in notificationsplugin.cpp), but the list has them in no order. */
const postedOrder = new Intl.Collator("en", { numeric: true }).compare;

/** id -> the reading of its list that waits for its turn: asked for again meanwhile, it is still done once. */
const listReads = new Map();
/** Makes the phone's notifications here what its list says. Resolves with false when there was no answer in time: what was known stays. */
function loadNotes(id) {
  if (!listReads.has(id)) listReads.set(id, inTurn(() => readList(id)));
  return listReads.get(id);
}

async function readList(id) {
  listReads.delete(id);
  const { notes } = phone(id);
  try {
    const [ids] = await call(devicePath(id, "notifications"), `${IFACE}.notifications`, "activeNotifications");
    for (const n of [...notes.keys()]) if (!ids.includes(n)) notes.delete(n);
    for (const n of ids.sort(postedOrder)) if (!notes.has(n)) await loadNote(id, n);
    return true;
  } catch (e) {
    logOnce(`notifications of ${phones.get(id) ?? id}: ${e.message}`);
    if (e.unheard) return false;
    notes.clear(); // the notifications plugin is off on this phone
    return true;
  }
}

/** Dismisses a notification on the phone, and here at once. */
async function dismiss(id, noteId) {
  try {
    await call(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "dismiss");
  } catch (e) {
    // it may have gone in the same moment, by itself or by the press before: that is as well
    if (!(await loadNotes(id)) || phone(id).notes.has(noteId)) throw e;
  }
  dropNotes(id, noteId);
}

// ---------- events from KDE Connect ----------

let monitor = null;
/** How long to wait before the listener is started again when it ended: at once, then longer while it keeps ending. */
const MONITOR_AGAIN = [200, 1_000, 5_000, 15_000, 60_000];
/** How often in a row it ended soon after its start. */
let monitorEnds = 0;

function startMonitor() {
  const matches = [
    `type='signal',sender='${SERVICE}',path_namespace='${ROOT}'`,
    // the popups KDE Connect puts on the desktop and closes, and the numbers the desktop gives them: see followPopup
    `type='method_call',sender='${SERVICE}',interface='org.freedesktop.Notifications'`,
    "type='method_return',sender='org.freedesktop.Notifications'",
    // the way they go from inside a Flatpak or Snap
    `type='method_call',sender='${SERVICE}',interface='org.freedesktop.portal.Notification'`,
    // KDE Connect started, quit or restarted
    `type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${SERVICE}'`,
    // what ownerNow() asks: see `knock` below
    `type='method_call',interface='org.freedesktop.DBus',member='GetNameOwner',arg0='${SERVICE}'`,
  ];
  let child;
  try {
    child = spawn("busctl", ["--user", "--json=short", "monitor", ...matches.map((m) => `--match=${m}`)], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    // no memory for another program, for example
    logOnce(`cannot run busctl: ${e.message}`);
    return void setTimeout(startMonitor, MONITOR_AGAIN[Math.min(monitorEnds++, MONITOR_AGAIN.length - 1)]);
  }
  monitor = child;
  const began = Date.now();
  let [listens, ended] = [false, false];
  // busctl does not say when it starts to listen, so the bus is asked something it hears as well,
  // until it does. What changed before that went unheard: it is looked up then
  const knock = async (times) => {
    if (listens || ended) return;
    await ownerNow();
    if (times > 1) setTimeout(knock, 200, times - 1);
    else if (!listens && !ended) refreshPhones();
  };
  setTimeout(knock, 200, 20);
  const end = (wait) => {
    if (ended) return;
    ended = true;
    monitor = null;
    if (Date.now() - began > 60_000) monitorEnds = 0;
    wait ??= MONITOR_AGAIN[Math.min(monitorEnds++, MONITOR_AGAIN.length - 1)];
    if (!quitting) setTimeout(startMonitor, wait);
  };
  let buffer = "";
  child.stdout.setEncoding("utf8"); // a letter of several bytes may come in two pieces
  child.stdout.on("data", (chunk) => {
    if (!listens) refreshPhones();
    listens = true;
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try {
        onBusMessage(JSON.parse(line));
      } catch (e) {
        log(`bus message: ${e.message}`);
      }
    }
  });
  child.stderr.on("data", (d) => logOnce(`busctl monitor: ${String(d).trim()}`));
  child.on("error", (e) => {
    logOnce(`cannot run busctl: ${e.message}`);
    end(e.code === "ENOENT" ? MONITOR_AGAIN.at(-1) : undefined); // not there at all: no use in trying often
  });
  child.on("exit", () => end());
}

/** id -> reads the phone's media, one read at a time: a player that starts announces several changes at once. */
const mediaReads = new Map();
function mediaChanged(id) {
  if (!mediaReads.has(id)) mediaReads.set(id, oneAtATime(() => loadMedia(id).then(renderAll)));
  mediaReads.get(id)();
}

function onBusMessage(m) {
  const data = m.payload?.data ?? [];
  if (m.member === "GetNameOwner") return; // only shows that the listener listens
  if (m.type === "method_call" || m.type === "method_return") return followPopup(m, data);
  if (m.type !== "signal") return;
  if (m.member === "NameOwnerChanged") {
    for (const each of known.keys()) forgetPhone(each);
    awaySeen = false;
    return void refreshPhones();
  }
  const [, id, plugin, noteId] = (m.path ?? "").match(/^\/modules\/kdeconnect\/devices\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/) ?? [];
  if (id && m.member === "reachableChanged" && data[0] === false) forgetPhone(id); // even if it is back before it is looked for
  switch (m.member) {
    case "deviceListChanged":
    case "deviceVisibilityChanged":
    case "deviceAdded":
    case "deviceRemoved":
    case "reachableChanged":
    case "pairStateChanged":
    case "pluginsChanged":
    case "nameChanged":
      return void refreshPhones();
    case "typeChanged":
      kinds.delete(id);
      return void refreshPhones();
  }
  if (!id) return;
  if (plugin === "battery" && m.member === "refreshed") {
    take(id, "battery", ++askings, { charging: data[0], charge: data[1] });
  } else if (plugin === "mprisremote" && m.member === "propertiesChanged") {
    return void mediaChanged(id);
  } else if (plugin === "connectivity_report" && m.member === "refreshed") {
    take(id, "network", ++askings, data[1] >= 0 ? { type: data[0], strength: data[1] } : null);
  } else if (plugin === "telephony" && m.member === "callReceived") {
    const [event, number, name] = data;
    const who = name || number || "Unknown";
    if (event === "callReceived" || event === "ringing") {
      const ringing = { who, at: Date.now() };
      phone(id).ringing = ringing;
      setTimeout(() => phone(id).ringing === ringing && endRinging(id), RINGING_FOR_AT_MOST);
    } else if (event === "missedCall") {
      phone(id).ringing = null;
      phone(id).missed.push(who);
      dialsOnMissed(id, who);
    } else if (event === "talking" || event === "callEnded") {
      phone(id).ringing = null; // answered, or over: only KDE Connect's master says so (December 2026)
    }
  } else if (plugin === "notifications" && noteId) {
    // all that releases say of a notification that changed
    if (m.member === "ready") noteChanged(id, noteId, false);
    return;
  } else if (plugin === "notifications") {
    if (m.member === "notificationPosted" || m.member === "notificationUpdated") {
      if (typeof data[0] === "string") noteChanged(id, data[0], m.member === "notificationPosted");
      return;
    }
    if (m.member === "notificationRemoved" && data[0]) dropNotes(id, data[0]);
    if (m.member === "allNotificationsRemoved") dropNotes(id);
  } else {
    return;
  }
  renderAll();
}

function endRinging(id) {
  phone(id).ringing = null;
  renderAll();
}

/**
 * KDE Connect puts a popup on the desktop for a call and closes it when the call is answered,
 * rejected or given up, and up to 26.12 it says nothing else of that. It closes others all the
 * time, one for each notification that is cleared on the phone. So the call's own is followed: the
 * daemon asks for it (Notify), the desktop answers with its number, and that one is closed. Through
 * the portal the daemon names it itself. What stays unseen up to 26.12 is that a call was answered
 * after its popup was closed by hand, or with these popups switched off in the desktop's settings:
 * that one flashes until RINGING_FOR_AT_MOST.
 */
function followPopup(m, data) {
  const calls = [...known].filter(([, p]) => p.ringing).map(([id, p]) => [id, p.ringing]);
  if (m.type === "method_return") {
    for (const [, ringing] of calls) if (ringing.asked === `${m.destination} ${m.reply_cookie}`) ringing.popup = data[0];
    return;
  }
  if (m.member === "CloseNotification" || m.member === "RemoveNotification") {
    for (const [id, ringing] of calls) if (ringing.popup === data[0]) endRinging(id);
    return;
  }
  // Notify(application, replaces, icon, title, text, buttons, hints, timeout) or AddNotification(name, { title, ... }):
  // a call's has the phone's name for a title, and comes right after the phone began to ring
  const portal = m.member === "AddNotification";
  if (!portal && m.member !== "Notify") return;
  // the event is a missed call's when the popup of one was still open: the daemon uses that again
  if (!portal && !["callReceived", "missedCall"].includes(data[6]?.["x-kde-eventId"]?.data)) return;
  const title = portal ? data[1]?.title?.data : data[3];
  // (a phone that connected as it rang has no name here yet)
  const [, ringing] = calls.find(([id, r]) => !r.asked && (phones.get(id) ?? title) === title) ?? [];
  if (!ringing) return;
  if (portal) ringing.asked = ringing.popup = data[0];
  else ringing.asked = `${m.sender} ${m.cookie}`;
}

// ---------- the keys ----------

/** context -> { action, settings } of the controls on screen */
const controls = new Map();
/** context -> { title, state } last sent, to send only changes */
const shown = new Map();
/** context -> { text, until } a short message on the key */
const notices = new Map();
/** context -> the timer that disarms a quick-text key again */
const armed = new Map();
/** The texts that are on their way, each with its key: see textOf(). */
const sending = new Set();
const textOf = (context, settings) => JSON.stringify([context, settings]);
/** Is this action, with these settings, on the control now? Another may have taken its place while something was waited for. */
const isStill = (context, action, settings) => controls.get(context)?.action === action && isDeepStrictEqual(controls.get(context).settings, settings);
let blinkOn = false;

/** What a person sees as one character: an emoji, a flag or a letter with its accents is one, and never cut in half. */
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function short(s, n = 22) {
  if (s.length <= n) return s;
  let [count, end] = [0, 0];
  for (const { index } of characters.segment(s)) {
    if (count === n - 1) end = index;
    if (++count > n) return s.slice(0, end) + "…";
  }
  return s;
}

/**
 * A key's words as HubDeck can draw them. It puts values of its own in the place of {time}, {song}
 * and a few more in a label (its engine/rules.rs), and leaves a name it doesn't know as it is: a
 * character that takes no room and shows nothing makes each name one of those. A control character
 * would keep it from drawing any of the keys.
 */
const label = (text) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replaceAll("{", "{\u2060");

/**
 * A press sooner than this (ms) after another message came on a key or dial by itself was meant for
 * what was there before: nothing is dismissed that nobody has seen.
 */
const SEEN_AFTER = 700;
/** context -> { what, since }: the message a key's press would dismiss, or what a dial shows (a message, "call", or "" for its face), and since when. */
const onScreen = new Map();
/** A message as onScreen has it: another one once its words are news. A chat's are, also when it changed silently. */
const asShown = (id, [noteId, note]) => `${id}/${noteId} ${note.at} ${note.chat ? note.text : ""}`;

function showing(context, what) {
  const before = onScreen.get(context);
  if (before?.what !== what) onScreen.set(context, { what, since: before ? steady() : -SEEN_AFTER });
}

/** Was this on the control long enough, at the time of the press, for the press to be meant for it? */
function wasSeen(context, what, pressed = steady()) {
  const now = onScreen.get(context) ?? { what: "", since: -SEEN_AFTER };
  return now.what === what && pressed - now.since >= SEEN_AFTER;
}

/** What is on the control now came with the user's own turn or press: the next press is for it, however soon, but not one made before it was there. `what`: if it is this, and nothing else came meanwhile. */
function broughtByUser(context, what = null) {
  const now = onScreen.get(context);
  if (now && (what === null || now.what === what)) now.since = steady() - SEEN_AFTER;
}

function look(context, { action, settings }) {
  const notice = notices.get(context);
  if (notice && notice.until > steady()) return { title: notice.text, state: false };
  const id = resolve(settings);
  const p = id ? phone(id) : null;
  switch (action) {
    case "battery": {
      if (!p) return { title: "Phone\noffline", state: false };
      if (!p.battery || p.battery.charge < 0) return { title: "Battery\nunknown", state: false };
      const { charge, charging } = p.battery;
      const low = Number(settings?.low ?? 20);
      return { title: `${charge}%${charging ? "\nCharging" : ""}`, state: !charging && charge <= low };
    }
    case "calls": {
      if (!p) return { title: null, state: false };
      if (p.ringing) return { title: `Calling\n${short(p.ringing.who)}`, state: blinkOn };
      if (p.missed.length) {
        const label = p.missed.length > 1 ? `${p.missed.length} missed` : "Missed";
        return { title: `${label}\n${short(p.missed.at(-1))}`, state: true };
      }
      return { title: null, state: false };
    }
    case "notifications": {
      if (!p) return { title: "Phone\noffline", state: false };
      const notes = filtered(p, settings);
      const next = newestToDismiss(notes);
      showing(context, next ? asShown(id, next) : "");
      if (!notes.length) return { title: settings?.app ? `No ${short(String(settings.app), 12)}\nnotifications` : "No\nnotifications", state: false };
      const [, newest] = next ?? notes.at(-1); // the one a press dismisses, if any can be
      const what = settings?.app ? newest.title : `${newest.appName}: ${newest.title}`;
      return { title: `${notes.length}\n${short(what)}`, state: true };
    }
    case "media": {
      if (!p) return { title: "Phone\noffline", state: false };
      const media = p.media;
      if (!media) return { title: "Nothing\nplaying", state: false };
      return { title: `${short(media.title || media.player, 16)}\n${short(media.artist || "", 16)}`.trim(), state: media.playing };
    }
    case "away":
      return awayLook();
    case "sms":
      if (sending.has(textOf(context, settings))) return { title: "Sending…", state: true };
      if (armed.has(context)) return { title: "Press again\nto send", state: true };
      return { title: null, state: false };
    default:
      return { title: null, state: false };
  }
}

const newestToDismiss = (notes) => notes.findLast(([, n]) => n.dismissable);

function filtered(p, settings) {
  const app = String(settings?.app ?? "").trim().toLowerCase();
  return [...p.notes].filter(([, n]) => !app || String(n.appName).toLowerCase().includes(app));
}

function render(context) {
  const control = controls.get(context);
  if (!control) return;
  if (control.action === "dial") return renderDial(context);
  drawing(context, () => {
    const now = look(context, control);
    const before = shown.get(context);
    if (before?.title !== now.title) send({ event: "setTitle", context, title: now.title });
    if (before?.state !== now.state) send({ event: "setState", context, state: now.state });
    shown.set(context, now);
  });
}

function renderAll() {
  const anyRinging = [...known.values()].some((p) => p.ringing);
  if (anyRinging && !blinkTimer) blinkTimer = setInterval(() => ((blinkOn = !blinkOn), renderAll()), 500);
  if (!anyRinging && blinkTimer) {
    clearInterval(blinkTimer);
    blinkTimer = null;
    blinkOn = false;
  }
  for (const context of controls.keys()) render(context);
}
let blinkTimer = null;

/** Draws one control. One that can't be drawn keeps what it shows: the others and the plugin go on. */
function drawing(context, draws) {
  try {
    draws();
  } catch (e) {
    wentWrong(`${controls.get(context)?.action} on ${context} can't be drawn`, e);
  }
}

function notice(context, text, ms = 2000) {
  const mine = { text, until: steady() + ms };
  notices.set(context, mine);
  render(context);
  setTimeout(() => {
    if (notices.get(context) !== mine) return; // a later one is there, with its own time
    notices.delete(context);
    render(context);
  }, ms + 50);
}

async function press(context, { action, settings }) {
  if (action === "away") return awayPress(context, settings);
  const id = resolve(settings);
  if (!id) return notice(context, settings?.phone ? `${short(settings.phone, 12)}\noffline` : "No phone\nconnected");
  try {
    switch (action) {
      case "ring":
        await call(devicePath(id, "findmyphone"), `${IFACE}.findmyphone`, "ring");
        return notice(context, "Ringing…");
      case "clipboard":
        await call(devicePath(id, "clipboard"), `${IFACE}.clipboard`, "sendClipboard");
        // KDE Connect gives an Android phone no copied picture or file, and doesn't say so
        return notice(context, "Sent\n(text only)");
      case "battery":
        await loadBattery(id);
        return render(context);
      case "calls": {
        const p = phone(id);
        p.missed = [];
        p.ringing = null;
        return renderAll();
      }
      case "notifications": {
        const pressed = steady();
        await loadNotes(id); // what the phone has now, in case a change went unannounced
        const notes = filtered(phone(id), settings);
        log(`notifications: ${phones.get(id)} has ${phone(id).notes.size}, ${notes.length} shown on ${context}`);
        const newest = newestToDismiss(notes);
        if (!newest) {
          renderAll();
          return notice(context, notes.length ? "Can't dismiss\nthis one" : "Nothing to\ndismiss");
        }
        // it came as the key was pressed: it shows now, and the next press is for it (HubDeck can run this on no key, too)
        if (controls.has(context) && !wasSeen(context, asShown(id, newest), pressed)) return renderAll();
        const next = newestToDismiss(notes.filter((n) => n !== newest));
        await dismiss(id, newest[0]);
        renderAll();
        return broughtByUser(context, next ? asShown(id, next) : "");
      }
      case "sms":
        return await sms(context, id, settings);
      case "media":
        return await mediaPress(context, id, settings);
    }
  } catch (e) {
    log(`${action}: ${e.message}`);
    if (isStill(context, action, settings)) notice(context, "Didn't\nwork");
  }
}

/**
 * A phone number as it is dialled, or "" for what is none. Only its digits go to kdeconnect-cli
 * (with a leading +, and * and #): it takes what stands between spaces for several people.
 */
function dialled(typed) {
  // what people put between digits: spaces, brackets, dashes, dots, and marks nobody sees that a copied number brings.
  // In "+44 (0)20 ..." the 0 is for who dials without the country's code
  const number = typed.replace(/^([\s\p{Cf}(]*(?:\+|00)[^(]*)\(\s*0\s*\)/u, "$1").replace(/[\s\p{Cf}\p{Pd}()./]/gu, "");
  // no number has more than 15 digits, and a 00 in front: more are two numbers
  const most = number.startsWith("00") ? 17 : 15;
  return /^\+?[\d*#]*\d[\d*#]*$/.test(number) && number.replace(/\D/g, "").length <= most ? number : "";
}

/**
 * Why the phone can't be given a text now, in a key's few words, or "". Asked before, as
 * kdeconnect-cli ends as if all was well either way. Nothing is said against it when KDE Connect
 * doesn't answer: the text is tried then.
 */
async function noTexts(id) {
  const [device, plugin] = await Promise.allSettled([props(devicePath(id), IFACE, "isReachable"), call(devicePath(id), IFACE, "hasPlugin", "s", "kdeconnect_sms")]);
  if (device.value?.isReachable === false) return `${short(phones.get(id) ?? "Phone", 12)}\noffline`;
  if (plugin.value?.[0] === false) return "SMS is off in\nKDE Connect";
  return "";
}

function disarm(context) {
  clearTimeout(armed.get(context));
  if (armed.delete(context)) render(context);
}

async function sms(context, id, settings) {
  const text = textOf(context, settings);
  if (sending.has(text)) return; // the press before this one is sending it
  const to = String(settings?.to ?? "").trim();
  const message = String(settings?.message ?? "On my way").trim();
  if (!to || !message) return notice(context, "Set a number\nand text");
  const number = dialled(to);
  if (!number) return notice(context, "Check the\nnumber");
  notices.delete(context); // of the text before: what this press did comes first
  if ((settings?.confirm ?? "yes") === "yes" && !armed.has(context)) {
    armed.set(context, setTimeout(() => disarm(context), ARMED_FOR));
    return render(context);
  }
  sending.add(text);
  disarm(context);
  render(context);
  let said = "";
  try {
    said = await noTexts(id);
    if (!said) await run("kdeconnect-cli", ["--device", id, `--send-sms=${message}`, `--destination=${number}`], 15_000);
  } catch (e) {
    if (!e.late) throw e;
    log(`sms: ${e.message}`);
    said = "Not sure it\nwas sent";
  } finally {
    sending.delete(text);
  }
  // the phone never says whether the text went out from there
  if (isStill(context, "sms", settings)) notice(context, said || "Sent to\nphone");
}

// ---------- phone media ----------

function loadMedia(id) {
  return load(id, "media", async () => {
    const p = await props(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "player", "isPlaying", "title", "artist", "volume");
    return p.player ? { player: p.player, playing: p.isPlaying, title: p.title, artist: p.artist, volume: p.volume } : null;
  });
}

async function mediaPress(context, id, settings) {
  const action = { next: "Next", previous: "Previous" }[settings?.press] ?? "PlayPause";
  await call(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "sendAction", "s", action);
  setTimeout(() => go("phone media", () => loadMedia(id).then(renderAll)), 400); // in case the phone's answer is slow
}

/** A turn that waited this long for the one before it is dropped (ms): the hand has long gone on. */
const TURN_WAITS = 1000;
/** Takes the turns that wait, each [when, ticks], and adds up those that still count. */
const addUp = (turns) => turns.splice(0).reduce((sum, [at, ticks]) => (steady() - at < TURN_WAITS ? sum + ticks : sum), 0);

/** A turn this soon after the last one goes on from the volume asked for then (ms): the phone takes a moment to change it and to say so. */
const STILL_TURNING = 2500;
/** id -> { turns, show, asked, at, busy }: the turns of a phone's media volume, on whichever control. */
const phoneVolumes = new Map();

/**
 * Turns the phone's media volume, one change at a time. `show` is given the volume asked for (0
 * to 100), or null when nothing plays there: KDE Connect has no volume to set then.
 */
async function turnPhoneVolume(id, ticks, show) {
  if (!phoneVolumes.has(id)) phoneVolumes.set(id, { turns: [], show, asked: 0, at: -STILL_TURNING, busy: false });
  const v = phoneVolumes.get(id);
  v.turns.push([steady(), ticks]);
  v.show = show;
  if (v.busy) return;
  v.busy = true;
  const path = devicePath(id, "mprisremote");
  const iface = `${IFACE}.mprisremote`;
  try {
    while (v.turns.length) {
      const by = addUp(v.turns) * 5;
      if (!by) continue;
      const { player, volume } = await props(path, iface, "player", "volume");
      if (!player) {
        v.show(null);
        continue;
      }
      const next = Math.min(100, Math.max(0, (steady() - v.at < STILL_TURNING ? v.asked : volume) + by));
      await run("busctl", ["--user", "set-property", SERVICE, path, iface, "volume", "i", String(next)]);
      [v.asked, v.at] = [next, steady()];
      v.show(next);
    }
  } finally {
    v.turns.length = 0;
    v.busy = false;
  }
}

async function mediaTurn(context, id, settings, ticks) {
  if (settings?.turn === "track") {
    await call(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "sendAction", "s", ticks > 0 ? "Next" : "Previous");
    return;
  }
  try {
    await turnPhoneVolume(id, ticks, (volume) => send({ event: "showFeedback", ...(volume === null ? { caption: "Nothing playing on the phone" } : { value: volume / 100, caption: "Phone volume" }) }));
  } catch (e) {
    logOnce(`phone volume: ${e.message}`);
    send({ event: "showFeedback", caption: "Can't change the phone's volume" });
  }
}

// ---------- away mode ----------
//
// While on, the phone leaving (out of reach, Wi-Fi off) for a while switches HubDeck to a profile
// and can lock the screen; its return switches back. It is remembered in away.json, so it works
// while its key is on another page or profile, and after a restart.

const AWAY_FILE = path.join(STATE_DIR, "away.json");
/** `key`: the one that turned it on, { context, profile }: other profiles may have an Away key in the same place. */
let away = { on: false, settings: {}, key: null, phoneId: null, gone: false, before: null };
try {
  away = { ...away, ...JSON.parse(readFileSync(AWAY_FILE, "utf8")) };
} catch {
  // first start
}
let awayTimer = null;
/** True once KDE Connect has answered: its daemon being down is not the phone leaving. */
let daemonUp = false;
/**
 * True once the phone was connected since KDE Connect, or the plugin, started. Until then its
 * absence is not its leaving: it may only be slow to connect again, with its owner at the desk.
 */
let awaySeen = false;

function saveAway() {
  try {
    saveState(AWAY_FILE, away);
  } catch (e) {
    logOnce(`cannot save away mode: ${e.message}`);
  }
}

function awayLook() {
  if (!away.on) return { title: "Away mode\noff", state: false };
  if (away.gone) return { title: "Away", state: true };
  return { title: `Away mode\non`, state: true };
}

function awayPress(context, settings) {
  away.on = !away.on;
  away.settings = settings ?? {};
  if (away.on) {
    away.phoneId = resolve(settings);
    if (!away.phoneId) {
      away.on = false;
      return notice(context, "No phone\nconnected");
    }
    awaySeen = true;
    away.key = { context, profile: null };
    awayKeyIn(away.key);
  } else {
    clearTimeout(awayTimer);
    awayTimer = null;
    away.gone = false;
  }
  saveAway();
  renderAll();
}

/** Finds out in which profile the key is that turned away mode on. */
async function awayKeyIn(key) {
  const profile = (await hubdeckState())?.active;
  if (!profile || away.key !== key) return;
  key.profile = profile;
  saveAway();
}

/**
 * An Away key came on screen while away mode is on, or its settings were changed: they count when
 * it is the key that turned it on. HubDeck tells only its place, so the profile is asked for: the
 * away profile may have a key there too, with other settings or none.
 */
async function awayKeySeen(context, settings) {
  const same = isDeepStrictEqual(settings, away.settings);
  if (same && !away.key?.profile && (away.key?.context ?? context) === context) {
    // which key it was is not known yet (an older version did not note it, or HubDeck did not answer): this one
    away.key = { context, profile: null };
    return awayKeyIn(away.key);
  }
  if (same || away.key?.context !== context) return;
  const key = away.key;
  const profile = (await hubdeckState())?.active;
  if (!away.on || away.key !== key || key.profile !== profile || controls.get(context)?.settings !== settings) return;
  away.settings = settings;
  away.phoneId = resolve(settings) ?? away.phoneId; // another phone may be meant now
  saveAway();
  awayCheck();
}

/** Called whenever the connected phones were looked up. */
function awayCheck() {
  if (!away.on || !away.phoneId) return;
  const here = daemonUp && phones.has(away.phoneId);
  awaySeen ||= here;
  if (!daemonUp || !awaySeen) {
    // not known where the phone is: its time starts again once KDE Connect answers, and the phone was there
    clearTimeout(awayTimer);
    awayTimer = null;
    return;
  }
  if (here) {
    clearTimeout(awayTimer);
    awayTimer = null;
    if (away.gone) comeBack();
  } else if (!away.gone && !awayTimer) {
    const delay = Math.max(1, Number(away.settings?.delay) || 30) * 1000;
    awayTimer = setTimeout(goAway, delay);
  }
}

let stateWaiters = [];
/** HubDeck's state, or null when it does not answer. */
function hubdeckState() {
  return new Promise((resolve) => {
    stateWaiters.push(resolve);
    send({ event: "getState" });
    setTimeout(() => {
      stateWaiters = stateWaiters.filter((waiter) => waiter !== resolve);
      resolve(null);
    }, 2000);
  });
}

async function goAway() {
  awayTimer = null;
  if (!away.on || !daemonUp || !awaySeen || phones.has(away.phoneId)) return;
  away.gone = true;
  away.before = null;
  saveAway();
  renderAll();
  log("away: the phone left");
  // the lock first: it does not wait for HubDeck
  if ((away.settings?.lock ?? "yes") === "yes") run("loginctl", ["lock-session"]).catch((e) => log(`away: cannot lock the screen: ${e.message}`));
  const profile = String(away.settings?.profile ?? "").trim();
  if (!profile) return;
  const state = await hubdeckState();
  if (!away.gone) return; // the phone is back already
  // `home` is the profile its user picked; `active` may be an app's own, there only while the app is in front
  away.before = state?.home ?? state?.active ?? away.key?.profile ?? null;
  saveAway();
  send({ event: "switchProfile", profile });
}

function comeBack() {
  away.gone = false;
  if ((away.settings?.back ?? "yes") === "yes" && away.before) send({ event: "switchProfile", profile: away.before });
  away.before = null;
  saveAway();
  renderAll();
  log("away: the phone is back");
}

// ---------- the Phone dial ----------
//
// Idle, the dial shows a face (clock, weather or the phone) and turning does a job (volume...).
// The weather face works like HubDeck's own weather: turning goes through the next hours, a press
// shows today, tomorrow and three days. A new message from the phone takes the screen: turning
// goes through the messages, a press dismisses the one shown, and after a while untouched the
// face comes back. A call takes the screen while the phone rings. The dial holds exactly the
// notifications the phone still has.

const FACES = ["clock", "weather", "status"];
/** How often the dial is looked at again: the weather's sky moves at this pace. */
const DIAL_EVERY = 200;
/** context -> { face, mode: "idle" | "message", note ("phone/number" of the one shown), index (where it was in the list), touched, overlay: { uri, until }, view, pick, callHidden, framing: { what, until } } */
const dials = new Map();
/** context -> the picture last sent */
const dialShown = new Map();

/**
 * True for a control whose picture is seen: HubDeck draws those of the keys and of a dial (`dial`,
 * `dial.1`) that is on screen. A knob, a hold or a double press (`dial:hold`) and an action it runs
 * on no control have none. Their presses and turns do their work at once: messages and a call that
 * nobody sees there don't take them.
 */
const seen = (context) => controls.has(context) && /^([^/]+\/)?(dial|keys)(\.\d+)?$/.test(context);

function dialOf(context, settings) {
  if (!dials.has(context)) {
    const face = FACES.indexOf(settings?.face ?? "clock");
    dials.set(context, { face: face < 0 ? 0 : face, mode: "idle", note: "", index: 0, touched: 0, overlay: null, view: { hour: 0, mode: 0 }, pick: 0, callHidden: 0, framing: null });
  }
  return dials.get(context);
}

/** The phone's notifications this dial shows, oldest first. */
function dialNotes(p, settings) {
  const apps = String(settings?.apps ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  return [...(p?.notes ?? [])].filter(([, n]) => !apps.length || apps.some((a) => String(n.appName).toLowerCase().includes(a)));
}

/** Where the message this dial shows is in its list now. Once it is gone, the dial goes on to the one before it. */
function dialAt(d, id, notes) {
  const at = notes.findIndex(([noteId]) => `${id}/${noteId}` === d.note);
  d.index = at >= 0 ? at : Math.min(Math.max(0, d.index - 1), notes.length - 1);
  d.note = `${id}/${notes[d.index][0]}`;
  return d.index;
}

/** Shows the message at this place of its list on the dial. */
function dialMessage(context, d, id, notes, at) {
  Object.assign(d, { mode: "message", note: `${id}/${notes[at][0]}`, index: at, touched: steady(), overlay: null });
  renderDial(context);
}

const popupMs = (settings) => Math.max(3, Number(settings?.popup ?? 10) || 10) * 1000;
const moves = (settings) => (settings?.motion ?? "yes") !== "no";

/** The call this dial shows now, if its phone rings and it was not hidden with a press. */
function dialCall(d, p) {
  return p?.ringing && d.callHidden !== p.ringing.at ? p.ringing : null;
}

function dialPicture(context, { settings }) {
  const d = dialOf(context, settings);
  const [now, at] = [Date.now(), steady()];
  if (d.overlay && d.overlay.until > at) {
    showing(context, "");
    return d.overlay.uri;
  }
  dress(settings);
  const hour12 = settings?.clock === "12" ? true : settings?.clock === "24" ? false : undefined;
  const id = resolve(settings);
  const p = id ? phone(id) : null;
  const ringing = dialCall(d, p);
  if (ringing) {
    showing(context, "call");
    return draw.call(ringing.who, blinkOn ? 1 : 0);
  }
  const notes = dialNotes(p, settings);
  const stays = popupMs(settings);
  if (d.mode === "message" && notes.length && at - d.touched < stays) {
    showing(context, asShown(id, notes[dialAt(d, id, notes)]));
    // the ring of time left moves in half-second steps
    const left = 1 - (Math.floor((at - d.touched) / 500) * 500) / stays;
    return draw.message(notes[d.index][1], d.index, notes.length, { left, now });
  }
  if (d.mode !== "idle") debug(`dial ${context}: mode ${d.mode} -> idle (${notes.length ? `shown ${Math.round((at - d.touched) / 1000)} s of ${stays / 1000}` : "no messages left"})`);
  d.mode = "idle";
  showing(context, "");
  // the picture being zoomed or moved: shown as it sits, for a moment after the last turn
  if (d.framing && d.framing.until > at && FACES[d.face] !== "weather") return draw.framing(d.framing.what);
  const waiting = notes.length;
  switch (FACES[d.face]) {
    case "weather": {
      const w = weatherFor(settings);
      if (w.choose) {
        d.pick = Math.min(d.pick, w.choose.length - 1);
        return draw.places(w.typed, w.choose[d.pick], d.pick, w.choose.length);
      }
      if (!w.current) return draw.weatherNote(w.error, { waiting });
      return draw.scene(w, d.view, moves(settings) ? (Math.round(now / DIAL_EVERY) * DIAL_EVERY) / 1000 % 3600 : 0.4, { waiting, from: now - w.got > WEATHER_OLD ? draw.since(w.got, now, hour12) : "" });
    }
    case "status":
      return draw.status(
        { connected: !!p, name: id ? phones.get(id) : String(settings?.phone || "Phone"), battery: p?.battery, network: p?.network, low: Number(settings?.low ?? 20) },
        { waiting },
      );
    default:
      return draw.clock(new Date(now), { waiting, seconds: moves(settings), hour12 });
  }
}

function renderDial(context) {
  const control = controls.get(context);
  if (!control) return;
  if (!seen(context)) {
    // the weather is kept at hand all the same, for a press that opens the forecast
    if (FACES[dialOf(context, control.settings).face] === "weather") weatherFor(control.settings);
    return;
  }
  drawing(context, () => {
    const uri = dialPicture(context, control);
    if (dialShown.get(context) === uri) return;
    if (!dialShown.has(context)) send({ event: "setTitle", context, title: "" }); // no label over the picture
    dialShown.set(context, uri);
    send({ event: "setImage", context, image: uri });
  });
}

/**
 * Shows a picture over the dial's face for a moment. `picture` draws it: it is called once the
 * dial's own font and colours are set, which another dial may have changed while this one waited.
 */
function dialOverlay(context, picture, ms = 1500) {
  const d = dials.get(context);
  if (!d || !seen(context)) return;
  drawing(context, () => {
    dress(controls.get(context)?.settings);
    d.overlay = { uri: picture(), until: steady() + ms };
  });
  renderDial(context);
}

/** The dials on screen that show this phone. */
function* dialsOf(id) {
  for (const [context, control] of controls) if (control.action === "dial" && resolve(control.settings) === id) yield [context, control];
}

/** A new notification arrived, or one with new words: dials that show its app switch to it. */
function dialsOnNew(id, noteId) {
  for (const [context, { settings }] of dialsOf(id)) {
    const notes = dialNotes(phone(id), settings);
    const at = notes.findIndex(([n]) => n === noteId);
    if (at < 0) continue;
    debug(`dial ${context}: a new message takes it (${at + 1} of ${notes.length})`);
    dialMessage(context, dialOf(context, settings), id, notes, at);
  }
}

/** A call was missed: its dials say so for a moment. */
function dialsOnMissed(id, who) {
  for (const [context, { settings }] of dialsOf(id)) {
    dialOf(context, settings);
    dialOverlay(context, () => draw.notice(who, "Missed call"), 5000);
  }
}

const around = (i, n) => ((i % n) + n) % n;

async function dialTurn(context, control, ticks) {
  if (DEBUG) debug(`dial ${context}: turn ${ticks}, before: ${debugDial(context, control.settings)}`);
  try {
    await dialTurned(context, control, ticks);
  } finally {
    if (DEBUG) debug(`dial ${context}: turn done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialTurned(context, { settings }, ticks) {
  const d = dialOf(context, settings);
  dress(settings);
  const id = resolve(settings);
  const p = id && seen(context) ? phone(id) : null;
  const notes = dialNotes(p, settings);
  // while the phone rings, turning still does its job below: turning the music down, usually
  if (d.mode === "message" && notes.length && !dialCall(d, p)) {
    dialMessage(context, d, id, notes, around(dialAt(d, id, notes) + Math.sign(ticks), notes.length));
    return broughtByUser(context);
  }
  broughtByUser(context); // who turns the dial has seen what is on it
  if (FACES[d.face] === "weather" && !dialCall(d, p)) {
    const w = weatherFor(settings);
    if (w.choose) {
      d.pick = around(d.pick + Math.sign(ticks), w.choose.length);
      return renderDial(context);
    }
    if ((settings?.weatherturn ?? "hours") === "hours") {
      if (!w.current) return;
      d.view = { mode: 0, hour: Math.min(Math.max(0, d.view.hour + ticks), Math.max(0, (w.hours?.length ?? 1) - 1)) };
      return renderDial(context);
    }
  }
  // the picture is being set up: turning zooms or moves it, on the faces that show it
  if (ADJUSTS.includes(settings?.adjust) && FACES[d.face] !== "weather" && !dialCall(d, p)) return adjustPicture(context, d, settings, ticks);
  switch (settings?.turn ?? "volume") {
    case "volume":
      return systemVolume(context, ticks);
    case "phonevolume":
      return phoneVolume(context, id, ticks);
    case "scroll":
      return scrollWindow(context, settings, ticks);
    case "face":
      d.face = around(d.face + Math.sign(ticks), FACES.length);
      d.view = { hour: 0, mode: 0 };
      return renderDial(context);
    case "messages":
      if (!notes.length) return dialOverlay(context, () => draw.notice("No messages"));
      dialMessage(context, d, id, notes, notes.length - 1);
      return broughtByUser(context);
  }
}

function nextFace(context, d) {
  if (!seen(context)) return; // its turns would do another face's job from then on, and nobody could tell why
  d.face = (d.face + 1) % FACES.length;
  d.view = { hour: 0, mode: 0 };
  renderDial(context);
}

/** A press on the weather face. True when it was handled here. */
function weatherPress(context, d, settings) {
  const w = weatherFor(settings);
  if (w.choose) {
    pickPlace(w.typed, w.choose[Math.min(d.pick, w.choose.length - 1)]);
    d.pick = 0;
    renderAll();
    return true;
  }
  switch (settings?.weatherpress ?? "view") {
    case "view":
      if (!w.current) return false;
      // now, today, tomorrow, three days; then on to the next face when a press changes faces
      if (d.view.mode === 3 && (settings?.press ?? "face") === "face") return false;
      d.view = { hour: 0, mode: (d.view.mode + 1) % 4 };
      renderDial(context);
      return true;
    case "forecast":
      if (!w.where) return false;
      // the page HubDeck's own weather opens
      send({ event: "openUrl", url: `https://www.meteoblue.com/en/weather/week/${w.where.latitude.toFixed(3)}N${w.where.longitude.toFixed(3)}E` });
      return true;
    case "refresh":
      weatherFor(settings, true);
      d.view = { hour: 0, mode: 0 };
      dialOverlay(context, () => draw.notice("Refreshing the weather…"), 900);
      return true;
  }
  return false;
}

async function dialPress(context, control) {
  if (DEBUG) debug(`dial ${context}: press, before: ${debugDial(context, control.settings)}`);
  try {
    await dialPressed(context, control);
  } finally {
    if (DEBUG) debug(`dial ${context}: press done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialPressed(context, { settings }) {
  const d = dialOf(context, settings);
  dress(settings);
  const id = resolve(settings);
  const p = id && seen(context) ? phone(id) : null;
  const notes = dialNotes(p, settings);
  try {
    const ringing = dialCall(d, p);
    if (ringing) {
      debug(`dial ${context}: press hides the call`);
      d.callHidden = ringing.at; // off this dial; the phone goes on ringing
      renderDial(context);
      return broughtByUser(context);
    }
    if (d.mode === "message" && notes.length) {
      const at = dialAt(d, id, notes);
      const [noteId, note] = notes[at];
      if (!wasSeen(context, asShown(id, notes[at]))) {
        // it has only just come, or something covers it: it shows now, and the next press is for it
        debug(`dial ${context}: press dismisses nothing: the message changed by itself just before`);
        return dialMessage(context, d, id, notes, at);
      }
      debug(`dial ${context}: press dismisses message ${at + 1} of ${notes.length} (dismissable: ${!!note.dismissable})`);
      if (!note.dismissable) return dialOverlay(context, () => draw.notice("The phone keeps this one"));
      const next = notes[at - 1] ?? notes[at + 1];
      await dismiss(id, noteId);
      d.touched = steady();
      renderAll();
      return broughtByUser(context, next ? asShown(id, next) : "");
    }
    // the last message, or a call, went by itself as the dial was pressed: the press was for that, not for the face
    const late = seen(context) && !wasSeen(context, "");
    // a place to pick comes first: there is no weather to show until then
    if (!late && FACES[d.face] === "weather" && weatherFor(settings).choose) {
      debug(`dial ${context}: press picks a place`);
      return void weatherPress(context, d, settings);
    }
    // messages waiting: a press shows them, newest first
    if (notes.length) {
      debug(`dial ${context}: press shows the messages (${notes.length})`);
      dialMessage(context, d, id, notes, notes.length - 1);
      return broughtByUser(context);
    }
    if (late) return void debug(`dial ${context}: press does nothing: what it was for went just before`);
    if (FACES[d.face] === "weather" && weatherPress(context, d, settings)) return void debug(`dial ${context}: press handled by the weather face`);
    debug(`dial ${context}: press does its own job (${String(settings?.press ?? "face").slice(0, 20)})`);
    switch (settings?.press ?? "face") {
      case "face":
        return nextFace(context, d);
      case "playpause":
        return await playPause(context);
      case "ring":
        if (!id) return dialOverlay(context, () => draw.notice("No phone connected"));
        await call(devicePath(id, "findmyphone"), `${IFACE}.findmyphone`, "ring");
        return dialOverlay(context, () => draw.notice("Ringing your phone…"), 2000);
    }
  } catch (e) {
    log(`dial: ${e.message}`);
    debugFile(`dial ${context}: press failed: ${e?.stack ?? e}`);
    dialOverlay(context, () => draw.notice("That didn't work"));
  }
}

// turns come faster than wpctl answers: add them up and send one change at a time
let volumeBusy = false;
const volumeTurns = [];
/** wpctl answers at once or hangs: longer than this it is given up (ms). */
const WPCTL_AT_MOST = 3000;
async function systemVolume(context, ticks) {
  volumeTurns.push([steady(), ticks]);
  if (volumeBusy) return;
  volumeBusy = true;
  try {
    while (volumeTurns.length) {
      const t = addUp(volumeTurns);
      if (t) await run("wpctl", ["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", `${Math.abs(t) * 2}%${t > 0 ? "+" : "-"}`], WPCTL_AT_MOST);
      if (volumeTurns.length) continue; // more came meanwhile
      const out = await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], WPCTL_AT_MOST);
      const v = Number(out.match(/([\d.]+)/)?.[1] ?? 0);
      const muted = /MUTED/.test(out);
      dialOverlay(context, () => draw.value(v, muted ? "Muted" : "Volume", { muted }));
    }
  } catch (e) {
    logOnce(`volume: ${e.message}`);
    dialOverlay(context, () => draw.notice("Can't change the volume (wpctl)"));
  } finally {
    volumeTurns.length = 0; // after an error: clicks made while it hung are not played out later
    volumeBusy = false;
  }
}

/** Scrolls the window under the mouse: clockwise is up (or right) as HubDeck's own Scroll, or the other way round if picked. */
async function scrollWindow(context, settings, ticks) {
  const clicks = Math.min(10, Math.max(1, Math.round(Number(settings?.scrollamount) || 1)));
  const way = settings?.scrollway === "down" ? -1 : 1;
  try {
    await scrolling.scroll(way * ticks * clicks, settings?.scrollaxis === "horizontal");
  } catch (e) {
    logOnce(`scroll: ${e.message}`);
    dialOverlay(context, () => draw.notice(/python3/.test(e.message) ? "Can't scroll: python3 is missing" : "Can't scroll (see HubDeck's log)"));
  }
}

async function phoneVolume(context, id, ticks) {
  if (!id) return dialOverlay(context, () => draw.notice("No phone connected"));
  try {
    await turnPhoneVolume(id, ticks, (volume) => dialOverlay(context, () => (volume === null ? draw.notice("Nothing playing on the phone") : draw.value(volume / 100, "Phone volume"))));
  } catch (e) {
    logOnce(`phone volume: ${e.message}`);
    dialOverlay(context, () => draw.notice("Can't change the phone's volume"));
  }
}

/** Play/pause the computer's player: the one playing, else the first. */
async function playPause(context) {
  const list = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames"]).catch(() => "");
  const names = list ? JSON.parse(list).data[0] : [];
  const players = names.filter((n) => n.startsWith("org.mpris.MediaPlayer2.") && !n.includes("kdeconnect"));
  if (!players.length) return dialOverlay(context, () => draw.notice("Nothing to play"));
  let chosen = players[0];
  for (const name of players) {
    const out = await run("busctl", ["--user", "--json=short", "get-property", name, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlaybackStatus"]).catch(() => "");
    if (out.includes('"Playing"')) {
      chosen = name;
      break;
    }
  }
  await run("busctl", ["--user", "call", chosen, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlayPause"]);
}

// ---------- the dial's background picture ----------
//
// A file named in the dial's settings by its path, behind the clock and phone faces. (HubDeck
// 0.2.5 gives a plugin no setting that picks a file; its "target" one is made for apps.) It is only ever read:
// looked at again every couple of seconds, read again when it changed, never when it is too big.
// A PNG or JPEG is read into pixels and shrunk on a thread of its own (picture-worker.js), and
// the square the dial shows is cut out of that here, as a small PNG, each time the picture is
// zoomed or moved. A WebP goes to HubDeck as it is. A GIF that moves is read on that thread into
// the dial's squares, each with how long the file shows it; a timer of its own (playMoving) puts
// the next one on the dial when it is due. It is read again once it was zoomed or moved; until
// then its first picture stands still, as any still picture would. A video (video.js) is played
// the same way: ffmpeg is run on it once and ends, and what it made of the video's first seconds
// goes round as a GIF's pictures do.
// How each picture was zoomed and moved with the dial is remembered in pictures.json.

const PICTURES_FILE = path.join(STATE_DIR, "pictures.json");
const PICTURES_KEPT = 50;
const PICTURE_LOOK_EVERY = 2000;
/** A file that takes longer than this to read is given up. */
const PICTURE_READ_AT_MOST = 30_000;
/** A file that could not be read for a reason that may pass is tried again after this long; one that takes too long, less often each time. */
const PICTURE_AGAIN = Number(process.env.KDC_PICTURE_AGAIN) || 60_000;
/** ffmpeg is stopped when no dial has named its file for this long. */
const PICTURE_UNNAMED = 1000;
/** A moving picture is cut anew this long after the dial last zoomed or moved it. */
const PICTURE_SETTLES = 1000;
/** How many squares cut out of one picture are kept: the one shown, and the ones just before. */
const CUTS_KEPT = 3;
/** What the "Picture: turning the dial" setting can be, besides off. */
const ADJUSTS = ["zoom", "x", "y"];
const [ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, MOVE_STEP] = [100, 400, 5, 4];
const within = (v, low, high) => Math.min(high, Math.max(low, v));
/** file -> { zoom (per cent), x, y (-100..100) }: how the picture was zoomed and moved. */
let framings = {};
try {
  const saved = JSON.parse(readFileSync(PICTURES_FILE, "utf8"));
  for (const [file, f] of Object.entries(saved)) {
    if ([f?.zoom, f?.x, f?.y].every(Number.isFinite)) framings[file] = { zoom: within(Math.round(f.zoom), ZOOM_MIN, ZOOM_MAX), x: within(Math.round(f.x), -100, 100), y: within(Math.round(f.y), -100, 100) };
  }
} catch {
  // none set up yet
}
/**
 * file -> { at, mtime, size, picture, why, loading, turned, tries, again }: the files looked at, and
 * why one is not shown; `turned`: when the dial last zoomed or moved it; `again`: when (steady())
 * it is tried once more, if reading it failed for a reason that may pass, `tries` times so far. `picture`: { id, mime, data, width,
 * height } to go as it is, or { pixels, width, height, cuts } for one that was shrunk: its pixels,
 * and the squares cut out of it for the dial. A GIF that moves, or a video, has `moving` too: { key, frames,
 * lasts, at, until }: the framing its squares were cut for, the squares in the order they show
 * ({ id, mime, data }), how long each stays (ms), which one shows now and until when.
 */
const pictureFiles = new Map();
let pictureSerial = 0;
/** The dials' settings, each as text, when a picture last failed for a reason that may pass: once a dial has others, it is tried again at once. */
let failedUnder = null;

/** Does a dial on screen name this file as its picture? */
const isNamed = (file) => [...controls.values()].some((c) => c.action === "dial" && pictureFile(c.settings) === file);

/** How a file's picture is zoomed and moved, as dial.js and picture.js take it. */
function framingOf(file) {
  const f = framings[file];
  return { zoom: (f?.zoom ?? 100) / 100, x: f?.x ?? 0, y: f?.y ?? 0 };
}
const framingKey = (framing) => `${framing.zoom} ${framing.x} ${framing.y}`;

/** A moving picture that was zoomed or moved since its squares were cut, and then left alone a moment. */
function toCutAnew(file, entry) {
  const moving = entry.picture?.moving;
  return !!moving && moving.key !== framingKey(framingOf(file)) && Date.now() - (entry.turned ?? 0) >= PICTURE_SETTLES;
}

/** The file the dial's settings name: a path as typed or pasted (quotes around it or not), a file:// address, or ~/... */
function pictureFile(settings) {
  let file = String(settings?.picture ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (file.startsWith("file://")) {
    try {
      file = fileURLToPath(file);
    } catch {
      // not an address of a file: said below, as any other name that is no full path
    }
  }
  if (file === "~" || file.startsWith("~/")) file = path.join(homedir(), file.slice(1));
  return file;
}

/** The dial's background picture with its framing, or null: none picked, not read yet, or not usable. */
function pictureOf(settings) {
  const asked = failedUnder && JSON.stringify(settings ?? {});
  if (failedUnder && !failedUnder.has(asked)) {
    failedUnder.add(asked);
    for (const e of pictureFiles.values()) if (e.again < Infinity) [e.at, e.again, e.tries] = [0, 0, 0];
  }
  const file = pictureFile(settings);
  if (!file) return null;
  let entry = pictureFiles.get(file);
  if (!entry) {
    entry = { at: 0, mtime: -1, size: -1, picture: null, why: "", loading: false, tries: 0, again: Infinity };
    pictureFiles.set(file, entry);
    if (pictureFiles.size > 8) pictureFiles.delete(pictureFiles.keys().next().value);
  }
  if (!entry.loading && (Date.now() - entry.at >= PICTURE_LOOK_EVERY || toCutAnew(file, entry))) {
    lookAtPicture(file, entry).catch((e) => {
      entry.loading = false;
      logOnce(`the dial's background picture: ${e.message}`);
    });
  }
  if (!entry.picture) return null;
  const framing = framingOf(file);
  const { pixels, width, height, moving } = entry.picture;
  if (moving && moving.key === framingKey(framing)) {
    // only now read, or not on a dial for a while: it moves on at once, whatever else the timer waits for
    if (moves(settings) && steady() >= moving.until) {
      clearTimeout(movingTimer);
      movingTimer = setTimeout(playMoving, 0);
    }
    // with motion off, the first picture stays
    return { ...moving.frames[moves(settings) ? moving.at : 0], width, height, ...framing, fitted: true };
  }
  return pixels ? { ...dialCut(entry.picture, framing), width, height, ...framing, fitted: true } : { ...entry.picture, ...framing };
}

/** The square of a shrunk picture that the dial shows when it is zoomed and moved so: { id, mime, data }. */
function dialCut(picture, framing) {
  const key = framingKey(framing);
  let cut = picture.cuts.get(key);
  if (!cut) {
    cut = { id: ++pictureSerial, mime: "image/png", data: pictures.dialCut(picture.pixels, pictures.seen(picture.width, picture.height, framing)).toString("base64") };
    if (picture.cuts.size >= CUTS_KEPT) picture.cuts.delete(picture.cuts.keys().next().value);
    picture.cuts.set(key, cut);
  }
  return cut;
}

/** The timer that waits for the next picture of a moving one to be due; null when none is waited for. */
let movingTimer = null;

/**
 * Moves a moving picture on to what shows at `now`; true when that is another one than before.
 * Pictures that were due while the plugin was busy are left out, so a round keeps its length;
 * after a long halt (the computer slept) it goes on from where it stood.
 */
function moveOn(moving, now) {
  if (!moving.until) {
    moving.until = now + moving.lasts[moving.at]; // just read: its first picture's time starts
    return false;
  }
  if (now < moving.until) return false;
  for (let i = 0; i < moving.frames.length && now >= moving.until; i++) {
    moving.at = (moving.at + 1) % moving.frames.length;
    moving.until += moving.lasts[moving.at];
  }
  if (now >= moving.until) moving.until = now + moving.lasts[moving.at];
  return true;
}

/**
 * The moving pictures' own clock: puts the picture that is due on each dial that shows one and
 * has motion on, and waits for the next. With no such dial it stops; the dial's regular look
 * starts it again.
 */
function playMoving() {
  clearTimeout(movingTimer);
  movingTimer = null;
  const now = steady();
  const moved = new Map(); // a moving picture -> did it change (two dials may show the same file)
  let next = Infinity;
  for (const [context, control] of controls) {
    if (control.action !== "dial" || !moves(control.settings)) continue;
    const moving = pictureFiles.get(pictureFile(control.settings))?.picture?.moving;
    if (!moving) continue;
    if (!moved.has(moving)) moved.set(moving, moveOn(moving, now));
    if (moved.get(moving)) renderDial(context);
    next = Math.min(next, moving.until);
  }
  clearTimeout(movingTimer);
  if (next < Infinity) movingTimer = setTimeout(playMoving, Math.max(1, next - steady()));
}

/** One file is read at a time: the next waits for this. */
let pictureQueue = Promise.resolve();

/**
 * Reads a picture file on a thread of its own: { pixels } (shrunk; with { moving } for a GIF that
 * moves, cut for `framing`), { picture } (as it is) or { why }, as picture.js's load() gives
 * them. Rejects when the file can't be read (the error then has `file` set) or when there is no
 * thread to read it on.
 */
function loadPicture(file, framing) {
  const job = pictureQueue.then(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, "picture-worker.js"), { workerData: { file, framing } });
        const timer = setTimeout(() => {
          worker.terminate();
          resolve({ why: "took too long to read", again: "slow" });
        }, PICTURE_READ_AT_MOST);
        const end = (settle, with_) => {
          clearTimeout(timer);
          settle(with_);
        };
        worker.once("message", (m) => (m?.failed ? end(reject, Object.assign(new Error(m.failed.message), { code: m.failed.code, file: true })) : end(resolve, m)));
        worker.once("error", (e) => end(reject, e));
        worker.once("exit", () => end(reject, new Error("the picture's reader stopped"))); // after an answer this changes nothing
      }),
  );
  pictureQueue = job.catch(() => {});
  return job;
}

/**
 * The same for a video, which ffmpeg reads: one at a time too, in its turn among the pictures.
 * { dropped: true } when no dial names the file any more: the next in turn does not wait for it.
 */
function loadVideo(file, reader, framing, shown) {
  const job = pictureQueue.then(async () => {
    let [named, dropped] = [steady(), !isNamed(file)];
    if (dropped) return { dropped };
    const look = setInterval(() => {
      if (isNamed(file)) named = steady();
      dropped ||= steady() - named >= PICTURE_UNNAMED;
      if (dropped) videos.stop(); // more than once: ffmpeg runs twice on a file
    }, DIAL_EVERY);
    const found = await videos.load(file, reader, framing, shown).finally(() => clearInterval(look));
    return dropped ? { dropped } : found;
  });
  pictureQueue = job.catch(() => {});
  return job;
}

/** Draw what follows as this dial's settings ask, its background picture included. */
function dress(settings) {
  draw.look(settings, pictureOf(settings));
}

/** Reads the file if it is new or has changed. The plugin goes on meanwhile: a slow disk holds nothing up. */
async function lookAtPicture(file, entry) {
  entry.loading = true;
  let [picture, why, changed, note, video, remark, aside, again] = [null, "", true, "", null, "", "", ""];
  // a video's first picture shows while ffmpeg cuts its squares, which takes some seconds
  const meanwhile = (pixels) => {
    if (entry.picture) return; // what was there stays until the new one is whole
    [entry.picture, entry.why] = [{ pixels, width: pixels.width, height: pixels.height, cuts: new Map(), id: ++pictureSerial }, ""];
    for (const [context, control] of controls) if (control.action === "dial" && pictureFile(control.settings) === file) renderDial(context);
  };
  const began = Date.now();
  try {
    if (!path.isAbsolute(file)) why = "needs its full path";
    else {
      const s = await stat(file);
      const same = s.mtimeMs === entry.mtime && s.size === entry.size;
      if (same && !toCutAnew(file, entry) && steady() < entry.again) changed = false;
      else {
        if (!same) entry.tries = 0;
        // a video may be any size: only its first seconds are read, and by ffmpeg
        video = s.isFile() ? await videos.formatOf(file) : null;
        if (!s.isFile()) why = "is not a file";
        else if (!video && s.size > pictures.MAX_FILE) why = pictures.tooBig(s.size);
        else {
          let found;
          const framing = framingOf(file);
          try {
            found = video ? await loadVideo(file, video, framing, meanwhile) : await loadPicture(file, framing);
          } catch (e) {
            if (e?.file) throw e; // the file can't be read: said below
            // no thread to be had: as the file is, when it is small enough for that
            logOnce(`the dial's background picture can't be shrunk here: ${e.message}`);
            found = { ...(s.size > pictures.MAX_BYTES ? { why: pictures.tooBig(s.size, pictures.MAX_BYTES) } : pictures.read(await readFile(file))), again: "no thread" };
          }
          if (found.dropped) {
            [entry.at, entry.loading] = [0, false]; // it is read when a dial names it again
            return;
          }
          ({ picture = null, why = "", note = "", remark = "", aside = "", again = "" } = found);
          // the file is as it was, only reading it failed this time: what the dial has of it stays, standing still
          if (why && again && same && entry.picture) [picture, why, remark] = [{ ...entry.picture, moving: undefined }, "", why];
          if (found.pixels) picture = { pixels: found.pixels, width: found.pixels.width, height: found.pixels.height, cuts: new Map() };
          if (found.pixels && found.moving) {
            const { frames, lasts, cut, mime = "image/png" } = found.moving;
            picture.moving = { key: framingKey(framing), lasts, at: 0, until: 0, frames: frames.map((data) => ({ id: ++pictureSerial, mime, data })) };
            note = `${video ? "a video, " : ""}moving: ${frames.length} pictures for ${lasts.reduce((sum, ms) => sum + ms, 0) / 1000} s${cut ? `, the file's first ${pictures.PLAYED / 1000} s` : ""}`;
          } else if (found.pixels && video) {
            note = `a video${note ? `; ${note}` : ""}`;
          }
        }
        [entry.mtime, entry.size] = [s.mtimeMs, s.size];
      }
    }
  } catch (e) {
    why = e?.code === "ENOENT" ? "was not found" : `cannot be read (${String(e?.code ?? "error").slice(0, 20)})`;
    [entry.mtime, entry.size] = [-1, -1];
  }
  entry.at = Date.now();
  entry.loading = false;
  if (changed) {
    // half a minute's work each time for one that takes too long: after 1, 2, 4 ... 64 minutes
    entry.again = again ? steady() + PICTURE_AGAIN * (again === "slow" ? 2 ** Math.min(entry.tries, 6) : 1) : Infinity;
    entry.tries = again ? entry.tries + 1 : 0;
    if (again) failedUnder = new Set([...controls.values()].map((c) => JSON.stringify(c.settings ?? {})));
  }
  if (!changed || (!picture && !entry.picture && why === entry.why)) return;
  if (picture) picture.id = ++pictureSerial;
  const said = entry.why || entry.remark;
  [entry.picture, entry.why, entry.remark] = [picture, why, remark];
  why ||= remark; // said as a file that can't be used is, though the picture shows
  // what became of it, for the debug log: now, and again when the log is switched on later
  entry.said = picture ? (picture.pixels ? `kept at ${picture.width}x${picture.height}${picture.moving || video ? `, ${note}` : ""}` : `${picture.mime} ${picture.width}x${picture.height}, as it is${note ? ` (${note})` : ""}`) : `not shown: it ${why}`;
  debug(`background picture: ${picture ? `read in ${Date.now() - began} ms, ${Math.ceil(entry.size / 1024)} KB, ` : ""}${entry.said}`);
  // pictures no dial names any more are let go: a shrunk one is a few megabytes
  for (const other of pictureFiles.keys()) {
    if (other !== file && !isNamed(other)) pictureFiles.delete(other);
  }
  if (why && why !== said) logOnce(`the dial's background picture ${why}`);
  if (aside) logOnce(`the dial's background picture ${aside}`);
  for (const [context, control] of controls) {
    if (control.action !== "dial" || pictureFile(control.settings) !== file) continue;
    // said on the dial too, once: a plain background with no word why would be a riddle
    if (why && why !== said) dialOverlay(context, () => draw.notice(`The picture ${why}`), 5000);
    else renderDial(context);
  }
}

let framingsTimer = null;
function saveFramings() {
  clearTimeout(framingsTimer);
  framingsTimer = null;
  try {
    saveState(PICTURES_FILE, framings);
  } catch (e) {
    logOnce(`cannot save the picture's place: ${e.message}`);
  }
}

/**
 * The dial turned while its settings say turning zooms or moves the picture. The new framing is
 * drawn at the dial's next look (DIAL_EVERY), not at every tick: each new framing is a new
 * picture to cut and to send.
 */
function adjustPicture(context, d, settings, ticks) {
  const file = pictureFile(settings);
  const entry = pictureFiles.get(file);
  if (!entry?.picture) return dialOverlay(context, () => draw.notice(file ? "No picture to adjust" : "Name a picture in the settings first"));
  entry.turned = Date.now();
  const what = settings.adjust;
  const by = Math.trunc(Number(ticks)) || 0;
  const f = { zoom: 100, x: 0, y: 0, ...framings[file] };
  if (what === "zoom") f.zoom = within(f.zoom + by * ZOOM_STEP, ZOOM_MIN, ZOOM_MAX);
  else f[what] = within(f[what] + by * MOVE_STEP, -100, 100);
  delete framings[file]; // the one set up last is kept longest
  framings[file] = f;
  for (const old of Object.keys(framings).slice(0, -PICTURES_KEPT)) delete framings[old];
  framingsTimer ??= setTimeout(saveFramings, 600); // one write for a run of turns
  d.framing = { what, until: steady() + 1500 };
  debug(`dial ${context}: picture ${what} -> ${f[what]}`);
}

// ---------- weather, from Open-Meteo (free, no account), as HubDeck's own weather gets it ----------

const GEOCODING = process.env.KDC_GEOCODING_URL ?? "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST = process.env.KDC_FORECAST_URL ?? "https://api.open-meteo.com/v1/forecast";
const WEATHER_EVERY = 15 * 60_000; // Open-Meteo updates every 15 minutes
/** Tried again this long after a download failed; twice as long after each further one, up to WEATHER_EVERY. */
const WEATHER_AGAIN = 60_000;
/** Weather older than this says from when it is; weather older than a day is not shown. */
const WEATHER_OLD = 60 * 60_000;
const WEATHER_GONE = 24 * 60 * 60_000;
const PLACES_FILE = path.join(STATE_DIR, "places.json");
const PLACES_KEPT = 50;
/** What was typed (lower case) -> { name, latitude, longitude }: the place found or picked for it. */
let picks = {};
try {
  const saved = JSON.parse(readFileSync(PLACES_FILE, "utf8"));
  for (const [typed, p] of Object.entries(saved)) if (isPlace(p)) picks[typed] = { name: String(p.name), latitude: p.latitude, longitude: p.longitude };
} catch {
  // none picked yet
}
/** What was typed (lower case) -> { hits, error, at, loading }: a search going on or waiting for a pick. */
const searches = new Map();
/**
 * "lat,lon|units" -> { where, current, hours, days, ahead, got, error, at, failed, loading }: `got`:
 * when this weather came; `at`: when it was last asked for, and `failed`: how often in a row in vain;
 * `ahead`: how far the place's clock is ahead of UTC (ms); the hours and days are all that came.
 */
const weathers = new Map();

function isPlace(p) {
  return !!p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;
}

/**
 * The dial's place. A HubDeck with the city search for plugins stores `Name|lat|lon`; otherwise it
 * is the name typed (and dials set up before the search keep theirs in `city`).
 */
function placeOf(settings) {
  const value = String(settings?.place || settings?.city || "").trim();
  const [name, lat, lon] = value.split("|");
  const at = { latitude: Number(lat), longitude: Number(lon) };
  return lat !== undefined && lon !== undefined && lat.trim() && lon.trim() && isPlace(at) ? { name: name.trim(), where: at } : { name: value, where: null };
}

/**
 * The weather face's weather: { place, where, current, hours, days } once there is some,
 * { choose, typed } while several places have the name typed, { error } or {} (loading).
 * `again`: get it from Open-Meteo now, a press asked for it.
 */
function weatherFor(settings, again = false) {
  let { name: place, where } = placeOf(settings);
  if (!place && !where) return { error: "Type a city in the dial's settings" };
  if (!where) {
    const typed = place.toLowerCase();
    const pick = picks[typed];
    if (pick) {
      place = pick.name;
      where = { latitude: pick.latitude, longitude: pick.longitude };
    } else {
      const s = searches.get(typed);
      if (!s || (!s.loading && s.retry && Date.now() - s.at > 60_000)) search(typed, place);
      if (s?.hits) return { choose: s.hits, typed: place };
      return s?.error ? { error: s.error } : {};
    }
  }
  const units = settings?.units === "imperial" ? "imperial" : "metric";
  const key = `${where.latitude},${where.longitude}|${units}`;
  const w = weathers.get(key);
  const wait = w?.failed ? Math.min(WEATHER_AGAIN * 2 ** (w.failed - 1), WEATHER_EVERY) : WEATHER_EVERY;
  if (!w?.loading && (!w || again || Math.abs(Date.now() - w.at) > wait)) loadWeather(key, where, units);
  if (w?.current && Date.now() - w.got < WEATHER_GONE) return { ...w, ...toCome(w), place };
  return w?.error ? { error: w.error, where } : { where };
}

/** The next 24 hours of this weather, from the current one at the place, and its days from today: it may be some hours old. */
function toCome({ hours, days, ahead }) {
  const now = new Date(Date.now() + ahead).toISOString(); // the place's own clock
  return {
    hours: hours.filter(([at]) => at.slice(0, 13) >= now.slice(0, 13)).slice(0, 24).map(([at, ...more]) => [at.slice(11, 16), ...more]),
    days: days.filter(([day]) => day >= now.slice(0, 10)),
  };
}

/**
 * Looks up a typed place: "Springfield" finds every Springfield, for the dial to pick from;
 * "Springfield, Illinois" or "Paris, US" narrows them by region, country or country code.
 */
async function search(typed, text) {
  searches.set(typed, { loading: true, at: Date.now() });
  try {
    const [name, ...rest] = text.split(",").map((s) => s.trim()).filter(Boolean);
    const geo = await fetchJson(`${GEOCODING}?name=${encodeURIComponent(name ?? "")}&count=10&language=en&format=json`);
    const wanted = rest.map((s) => s.toLowerCase());
    const hits = (Array.isArray(geo.results) ? geo.results : [])
      .filter((h) => isPlace(h) && typeof h.name === "string")
      .filter((h) => wanted.every((w) => [h.admin1, h.admin2, h.country, h.country_code].some((v) => String(v ?? "").toLowerCase().startsWith(w))))
      .map((h) => ({ name: h.name, detail: [h.admin1, h.country].filter((v) => typeof v === "string" && v).join(", "), latitude: h.latitude, longitude: h.longitude }));
    debug(`place search: ${hits.length} place(s) found (${Array.isArray(geo.results) ? geo.results.length : 0} in the answer)`);
    if (!hits.length) searches.set(typed, { error: `No place called ${text}. Check the spelling, or add the country, e.g. "Paris, France"`, at: Date.now() });
    else if (hits.length === 1) pickPlace(text, hits[0]);
    else searches.set(typed, { hits, at: Date.now() });
  } catch (e) {
    logOnce(`place search: ${e.message}`);
    debug(`place search failed: ${e.message}`);
    searches.set(typed, { error: "Can't search for the place right now", retry: true, at: Date.now() });
  }
  renderAll();
}

/** Remembers the place for what was typed, so it is asked once. */
function pickPlace(text, hit) {
  const typed = text.toLowerCase();
  delete picks[typed];
  picks[typed] = { name: hit.name, latitude: hit.latitude, longitude: hit.longitude };
  for (const old of Object.keys(picks).slice(0, -PLACES_KEPT)) delete picks[old];
  searches.delete(typed);
  try {
    saveState(PLACES_FILE, picks);
    debug(`place picked and saved (${Object.keys(picks).length} remembered)`);
  } catch (e) {
    logOnce(`cannot save the place: ${e.message}`);
    debug(`place picked, not saved: ${e.message}`);
  }
}

const numbers = (list) => (Array.isArray(list) ? list : []);

async function loadWeather(key, where, units) {
  const old = weathers.get(key);
  weathers.set(key, { ...old, where, loading: true });
  try {
    const unit = units === "imperial" ? "&temperature_unit=fahrenheit" : "";
    const f = await fetchJson(
      `${FORECAST}?latitude=${where.latitude.toFixed(4)}&longitude=${where.longitude.toFixed(4)}&current=temperature_2m,weather_code,is_day&hourly=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=3&timezone=auto${unit}`,
    );
    const code = (v) => (Number.isInteger(v) ? v : -1);
    if (!Number.isFinite(f.current?.temperature_2m)) throw new Error(typeof f.reason === "string" ? f.reason : "no weather in the answer");
    const current = { temperature: f.current.temperature_2m, code: code(f.current.weather_code), day: f.current.is_day !== 0 };
    // the place's clock, by its time zone; by the time in the answer, which may be a quarter of an
    // hour behind, when this computer's clock is wrong
    const zone = f.utc_offset_seconds * 1000;
    const off = Date.parse(`${f.current.time}Z`) - Date.now();
    const ahead = (Math.abs(off - zone) < 3_600_000 ? zone : off) || 0;
    const hours = numbers(f.hourly?.time)
      .map((x, i) => [String(x), f.hourly.temperature_2m?.[i], code(f.hourly.weather_code?.[i])])
      .filter(([, t]) => Number.isFinite(t));
    const days = numbers(f.daily?.time)
      .map((d, i) => [String(d), f.daily.temperature_2m_min?.[i], f.daily.temperature_2m_max?.[i], code(f.daily.weather_code?.[i])])
      .filter(([, lo, hi]) => Number.isFinite(lo) && Number.isFinite(hi));
    weathers.set(key, { where, current, hours, days, ahead, got: Date.now(), at: Date.now() });
    debug(`weather loaded: ${hours.length} hours, ${days.length} days`);
  } catch (e) {
    logOnce(`weather: ${e.message}`);
    debug(`weather failed: ${e.message}`);
    // the last weather, if there was one, stays until it is too old. After a long pause the count
    // starts over: a computer that wakes may just not have its network yet
    const paused = Date.now() - (old?.at ?? 0) > 2 * WEATHER_EVERY;
    weathers.set(key, { ...old, where, error: "No weather right now", at: Date.now(), failed: paused ? 1 : (old.failed ?? 0) + 1, loading: false });
  }
  renderAll();
}

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Which time zone the computer is in: where /etc/localtime leads, or, where that is a copy and no link, when it was put there. */
function zoneNow() {
  try {
    return `${realpathSync("/etc/localtime")} ${statSync("/etc/localtime").mtimeMs}`;
  } catch {
    return "";
  }
}
const ZONE_LOOK_EVERY = 60_000;
let [zone, zoneLooked] = [zoneNow(), Date.now()];

/** Node reads the time zone once and keeps it: after a journey the clock would show the time at home. Deleting TZ makes it read the zone again. */
function followZone() {
  zoneLooked = Date.now();
  if (process.env.TZ) return; // the user gave HubDeck a zone of its own
  const now = zoneNow();
  if (now === zone) return;
  zone = now;
  delete process.env.TZ;
}

// the clock, the sky moving, the pop-up running out, the volume ring fading; a moving picture
// has a clock of its own, which is started here when there is one to play
setInterval(() => {
  if (Math.abs(Date.now() - zoneLooked) >= ZONE_LOOK_EVERY) followZone();
  if (!movingTimer) playMoving();
  for (const [context, { action }] of controls) if (action === "dial") renderDial(context);
}, DIAL_EVERY);

// ---------- HubDeck ----------

const { HUBDECK_PORT: port, HUBDECK_PLUGIN: pluginId, HUBDECK_TOKEN: token } = process.env;
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let quitting = false;

/** The pictures sent to HubDeck since the debug log last noted the memory, and their size. */
const sent = { pictures: 0, bytes: 0 };
/** The profile HubDeck was last asked to switch to, until it answers that there is none of that name. */
let profileAsked = "";

function send(message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (message.event === "setImage") [sent.pictures, sent.bytes] = [sent.pictures + 1, sent.bytes + message.image.length];
  if (message.event === "switchProfile") profileAsked = String(message.profile);
  if (message.event === "setTitle" && message.title) message = { ...message, title: label(message.title) };
  // HubDeck can't read a message with half a character in it, and drops all of it
  ws.send(JSON.stringify(message, (_, value) => (typeof value === "string" ? value.toWellFormed() : value)));
}

function log(message) {
  send({ event: "log", message: `kdeconnect: ${message}` });
}

// ---------- debug log: what HubDeck sends and what the dial does with it ----------
// On while a file named `debug` or `debug.txt` is in the plugin's folder (or with KDC_DEBUG=1):
// the folder is looked at every few seconds, so making or deleting the file switches the log
// while the plugin runs, and each switch is said in HubDeck's log. Every line goes to HubDeck's
// log and to debug.log next to the remembered places. No texts from the settings, no messages,
// no names: only events, contexts, choices and counts.

/** The files that switch the log on: a file manager or an editor may add ".txt" to a new file's name. */
const DEBUG_NAMES = ["debug", "debug.txt"];
const DEBUG_LOOK_EVERY = 3000;
const debugAsked = () => process.env.KDC_DEBUG === "1" || DEBUG_NAMES.some((name) => existsSync(path.join(STATE_DIR, name)));
let DEBUG = debugAsked();
const DEBUG_FILE = path.join(STATE_DIR, "debug.log");
const DEBUG_FILE_MAX = 1_000_000;

function debugFile(line) {
  if (!DEBUG) return;
  try {
    let size = 0;
    try {
      size = statSync(DEBUG_FILE).size;
    } catch {
      // no file yet
    }
    if (size > DEBUG_FILE_MAX) writeFileSync(DEBUG_FILE, "");
    appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // the folder cannot be written: HubDeck's log still has the line
  }
}

function debug(message) {
  if (!DEBUG) return;
  debugFile(message);
  log(`debug: ${message}`);
}

/** The dial's settings by their kind, from the manifest: a new one is in the debug log on its own. */
const dialParams = require("./manifest.json").actions.find((a) => a.id === "dial").params;
const DIAL_CHOICES = dialParams.filter((p) => ["select", "number"].includes(p.type)).map((p) => p.key);
/** `city`: dials set up before the place search keep theirs there. */
const DIAL_TEXTS = [...dialParams.map((p) => p.key).filter((k) => !DIAL_CHOICES.includes(k)), "city"];

/** The dial's settings that are choices, not texts; of the texts only whether they are filled in. */
function debugSettings(settings) {
  const s = settings ?? {};
  const choices = DIAL_CHOICES.filter((k) => s[k] !== undefined).map((k) => `${k}=${String(s[k]).slice(0, 20)}`);
  const texts = DIAL_TEXTS.filter((k) => String(s[k] ?? "").trim()).map((k) => `${k}:set`);
  const others = Object.keys(s).filter((k) => !DIAL_CHOICES.includes(k) && !DIAL_TEXTS.includes(k));
  return [...choices, ...texts, ...(others.length ? [`other keys: ${others.join(",").slice(0, 80)}`] : [])].join(" ") || "none";
}

/** What a dial is doing, in one line. */
function debugDial(context, settings) {
  const d = dials.get(context);
  if (!d) return "no state yet";
  let weather = "";
  if (FACES[d.face] === "weather") {
    const w = weatherPeek(settings);
    weather = ` weather=${w}`;
  }
  const id = resolve(settings);
  const notes = dialNotes(id ? phone(id) : null, settings).length;
  return `face=${FACES[d.face]} mode=${d.mode} index=${d.index} pick=${d.pick} view=${d.view.mode}/${d.view.hour} overlay=${d.overlay && d.overlay.until > steady() ? "yes" : "no"} messages=${notes} phone=${id ? "found" : "none"}${weather}`;
}

/** The weather face's situation, without starting a search or a download. */
function weatherPeek(settings) {
  const { name, where } = placeOf(settings);
  if (!name && !where) return "no-place-typed";
  if (where) return "place-with-coordinates";
  const typed = name.toLowerCase();
  if (picks[typed]) return "place-picked";
  const s = searches.get(typed);
  if (!s) return "not-searched";
  if (s.loading) return "searching";
  if (s.hits) return `choose-of-${s.hits.length}`;
  return s.error ? "search-error" : "unknown";
}

const debugStarted = () => `version ${require("./manifest.json").version}, node ${process.version}, pid ${process.pid}`;

// How much memory and processor the plugin and HubDeck take: noted when the log starts and
// every ten minutes while it is on, so that a long run can be judged from the log alone. Only
// read: the plugin's own figures from Node, HubDeck's from /proc (it started the plugin, so it
// is the plugin's parent; where there is no /proc, only the plugin's are noted). The processor
// and the pictures sent are counted from the note before, whether the log was on all that time
// or not.
const MEMORY_EVERY = Number(process.env.KDC_MEMORY_EVERY) || 600_000;
const MB = (bytes) => `${Math.round(bytes / 1048576)} MB`;
const share = (seconds, of) => `${((100 * seconds) / Math.max(of, 0.001)).toFixed(1)}% of a core`;
const lasted = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`);
/** When the memory was last noted, and the processor time the plugin (µs) and HubDeck (s) had used by then. */
let measured = null;

/** A program by its pid, from /proc: { parent, name, now, most (bytes of memory), cpu (seconds so far) }, or null. */
function programNow(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // what follows the name, which may hold spaces
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0) * 1024;
    return { parent: Number(fields[1]), name: (/^Name:\s+(.*)$/m.exec(status)?.[1] ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 30), now: kb("VmRSS"), most: kb("VmHWM"), cpu: (Number(fields[11]) + Number(fields[12])) / 100 };
  } catch {
    return null; // it has ended, or there is no /proc here
  }
}

/** The programs HubDeck started, and those they started, but for the plugin and its own: [how many, their memory (bytes)]. */
function othersNow(hubdeck) {
  try {
    const programs = new Map();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const p = programNow(Number(name));
      if (p) programs.set(Number(name), p);
    }
    // up from a program to the one that started it, and on: is HubDeck there, and not by way of the plugin?
    const under = (pid) => {
      for (let at = pid, steps = 0; steps < 64; steps++) {
        if (at === process.pid) return false;
        const up = programs.get(at)?.parent;
        if (up === hubdeck) return true;
        if (up === undefined || up <= 1) return false;
        at = up;
      }
      return false;
    };
    let [count, bytes] = [0, 0];
    for (const [pid, p] of programs) if (pid !== hubdeck && under(pid)) [count, bytes] = [count + 1, bytes + p.now];
    return [count, bytes];
  } catch {
    return [0, 0];
  }
}

/** One line for the debug log: see above. The next is due MEMORY_EVERY after it, whenever it was made. */
let memoryTimer = null;
function memoryNote() {
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(memoryNote, MEMORY_EVERY);
  if (!DEBUG) return;
  const now = Date.now();
  const mine = process.memoryUsage();
  const cpu = process.cpuUsage();
  const used = cpu.user + cpu.system;
  const since = measured ? (now - measured.at) / 1000 : process.uptime();
  const parts = [`plugin ${MB(mine.rss)} (most ${MB(process.resourceUsage().maxRSS * 1024)}; heap ${MB(mine.heapUsed)}), ${share((used - (measured?.cpu ?? 0)) / 1e6, since)}`];
  const hubdeck = programNow(process.ppid);
  if (hubdeck) {
    parts.push(`HubDeck (${hubdeck.name}, pid ${process.ppid}) ${MB(hubdeck.now)} (most ${MB(hubdeck.most)})${measured?.hubdeck === undefined ? "" : `, ${share(hubdeck.cpu - measured.hubdeck, since)}`}`);
    const [count, bytes] = othersNow(process.ppid);
    parts.push(`other programs it started: ${count}, ${MB(bytes)}`);
  }
  const playing = [...controls.values()].some((c) => c.action === "dial" && moves(c.settings) && pictureFiles.get(pictureFile(c.settings))?.picture?.moving);
  parts.push(`${measured ? `in the last ${lasted(since)}` : "since the plugin started"}: ${sent.pictures} pictures sent (${MB(sent.bytes)})`, `a moving picture ${playing ? "is" : "is not"} playing`, `the plugin has run for ${lasted(process.uptime())}`);
  measured = { at: now, cpu: used, hubdeck: hubdeck?.cpu };
  [sent.pictures, sent.bytes] = [0, 0];
  debug(`memory: ${parts.join("; ")}`);
}
// the debug file made or deleted while the plugin runs
setInterval(() => {
  const asked = debugAsked();
  if (asked === DEBUG) return;
  if (asked) {
    DEBUG = true;
    debug(`debug log switched on: ${debugStarted()}; it is written to debug.log in the plugin's folder`);
    // what was read before the log was on
    for (const entry of pictureFiles.values()) if (entry.said) debug(`background picture, read earlier: ${entry.said}`);
    memoryNote();
  } else {
    debug("debug log switched off");
    DEBUG = false;
  }
}, DEBUG_LOOK_EVERY);

const logged = new Set();
/** Logs a problem the first time it happens, not on every refresh. */
function logOnce(message) {
  if (logged.has(message)) return;
  if (logged.size >= 200) logged.clear(); // not a list that grows for ever
  logged.add(message);
  log(message);
}

ws.onopen = () => {
  send({ event: "register", plugin: pluginId, token });
  debug(`started: ${debugStarted()}; the debug log is on, written to debug.log in the plugin's folder`);
  memoryNote();
  startMonitor();
  refreshPhones(); // and again every while, by itself
  started = true;
};

/**
 * context -> { count, at }: a dial's keyDowns whose keyUp is still to come, also when the dial has
 * left the screen meanwhile, and when it was last pressed or turned. HubDeck's swap setting (see
 * heldBack) can have two at once: a press while a turn is not over yet. One left from long before
 * lost its keyUp, as HubDeck 0.2.5 does when the page changes.
 */
const dialDown = new Map();
const DOWN_TOGETHER = 2_000;

/**
 * What a press or a turn is for: the action and its settings come with it. A control that is not
 * on screen is not kept: HubDeck runs an action on no control (`run`, since 0.2.9), and nobody
 * would say when that is over.
 */
function heard(m) {
  const control = { action: m.action, settings: m.settings ?? {} };
  if (controls.has(m.context)) controls.set(m.context, control);
  return control;
}

/** Does a dial's press or turn, and keeps nothing of a dial that is not on screen. */
function onDial(what, context, work) {
  go(`the dial's ${what}`, work).then(() => controls.has(context) || dials.delete(context));
}

function pressed(context, control) {
  if (control.action === "dial") onDial("press", context, () => dialPress(context, control));
  else go(control.action, () => press(context, control));
}

/**
 * With HubDeck's "Swap turning and turning while pressed", a plain turn comes as a keyDown, the
 * turn right after it (30 ms later at most: its engine/plugins.rs) and a keyUp once the turning
 * has stopped. So the press of a control that turns is held back until a turn could have come, or
 * the keyUp has: a real one comes with both at once then. context -> { timer, control }
 */
const heldBack = new Map();
const TURN_FOLLOWS_WITHIN = 50;
/**
 * A dial can click as it is pushed, too, and that is a press all the same: then it is let go
 * sooner after the click than HubDeck ends such a turn (450 ms). context -> { control, note, at }:
 * the press dropped for a turn, the message that was shown then, and when the turning went on last
 */
const dropped = new Map();
const LET_GO_WITHIN = 300;

function holdBack(context, control) {
  endHold(context, true);
  dropped.delete(context);
  heldBack.set(context, { control, timer: setTimeout(() => endHold(context, true), TURN_FOLLOWS_WITHIN) });
}

/** `press`: it was one. Otherwise it was the beginning of a turn, and is dropped. */
function endHold(context, press) {
  const held = heldBack.get(context);
  if (!held) return;
  clearTimeout(held.timer);
  heldBack.delete(context);
  if (press) return pressed(context, held.control);
  dropped.set(context, { control: held.control, note: dials.get(context)?.note, at: 0 });
  debug(`${held.control.action} ${context}: the press was the beginning of a turn (HubDeck's swap setting): no press, unless it is let go soon`);
}

/** A control was let go: does the press that was dropped for a click by accident. */
function letGo(context) {
  endHold(context, true);
  const press = dropped.get(context);
  dropped.delete(context);
  if (!press || steady() - press.at >= LET_GO_WITHIN) return;
  const d = dials.get(context);
  if (d?.mode === "message" && d.note !== press.note) {
    // the click went on to another message: the press was for the one before
    d.note = press.note;
    renderDial(context);
    broughtByUser(context);
  }
  pressed(context, press.control);
}

ws.onmessage = ({ data }) => {
  let m;
  try {
    m = JSON.parse(data);
  } catch {
    return; // not a message
  }
  if (DEBUG && m?.event !== "state") {
    const extra = [m?.ticks !== undefined ? `ticks=${m.ticks}` : "", m?.event === "error" ? `message=${String(m.message).slice(0, 200)}` : "", m?.action === "dial" ? `settings: ${debugSettings(m.settings)}` : ""].filter(Boolean).join(" ");
    debug(`received ${m?.event} action=${m?.action} context=${m?.context}${extra ? ` ${extra}` : ""}`);
  }
  switch (m?.event) {
    case "willAppear":
      controls.set(m.context, { action: m.action, settings: m.settings ?? {} });
      if (m.action === "away" && away.on) awayKeySeen(m.context, controls.get(m.context).settings);
      // another action, or another text, may be on this key now
      notices.delete(m.context);
      disarm(m.context);
      shown.delete(m.context);
      dialShown.delete(m.context);
      if (m.action === "dial") {
        if (DEBUG && dials.has(m.context)) debug(`dial ${m.context}: willAppear forgets its state (was: ${debugDial(m.context, m.settings)})`);
        dials.delete(m.context); // settings changed: start from its face
      }
      render(m.context);
      break;
    case "willDisappear":
      controls.delete(m.context);
      disarm(m.context);
      shown.delete(m.context);
      dialShown.delete(m.context);
      break;
    case "keyDown": {
      const control = heard(m);
      if (m.action === "dial" && controls.has(m.context)) {
        const before = dialDown.get(m.context);
        dialDown.set(m.context, { count: before && steady() - before.at < DOWN_TOGETHER ? before.count + 1 : 1, at: steady() });
      }
      const turns = ["dial", "media"].includes(m.action) && !/(^|\/)keys\./.test(m.context);
      if (turns) holdBack(m.context, control);
      else pressed(m.context, control);
      break;
    }
    case "keyUp": {
      letGo(m.context);
      if (m.action !== "dial") break;
      // the release of a press that was done at its keyDown
      const down = dialDown.get(m.context);
      if (down) {
        if (--down.count <= 0) dialDown.delete(m.context);
        break;
      }
      // HubDeck (from 0.2.7) tells what was pressed that it was let go, also when its control has
      // left the screen meanwhile: nothing to do, and nothing to draw there any more
      if (!controls.has(m.context)) break;
      // A keyUp with no keyDown before it: HubDeck (0.2.5) sends a press this way when the control
      // also has a hold or a double press bound. It is the press, every time: quick presses in
      // a row all count (leaving out a close second one made them count now and then).
      debug(`dial ${m.context}: keyUp without keyDown: taken as the press`);
      pressed(m.context, heard(m));
      break;
    }
    case "dialRotate": {
      endHold(m.context, false);
      for (const now of [dropped.get(m.context), dialDown.get(m.context)]) if (now) now.at = steady();
      const control = heard(m);
      if (m.action === "dial") onDial("turn", m.context, () => dialTurn(m.context, control, m.ticks));
      else if (m.action === "media") {
        const id = resolve(control.settings);
        if (!id) break;
        mediaTurn(m.context, id, control.settings, m.ticks).catch((e) => logOnce(`media: ${e.message}`));
      }
      break;
    }
    case "state": {
      const waiting = stateWaiters;
      stateWaiters = [];
      for (const resolve of waiting) resolve(m.state);
      break;
    }
    case "error": {
      // something the plugin sent was wrong: in HubDeck's log, as its answer comes to the plugin only
      console.error(m.message);
      const profile = /profile/.test(m.message) && profileAsked;
      profileAsked = "";
      if (profile) log(`HubDeck says: ${m.message} (asked for "${short(profile, 60)}")`);
      else logOnce(`HubDeck says: ${m.message}`); // once: were it the log line that is wrong, this would go round and round
      break;
    }
  }
};

// HubDeck closed the connection: quit, it starts the plugin again next time
ws.onclose = () => {
  quitting = true;
  if (framingsTimer) saveFramings();
  monitor?.kill();
  process.exit(0);
};
