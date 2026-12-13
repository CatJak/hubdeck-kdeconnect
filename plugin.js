// HubDeck plugin for KDE Connect: ring the phone, its battery, incoming calls, its clipboard,
// its notifications and quick texts, on deck keys; and the Phone dial (see below).
//
// Talks to the KDE Connect daemon (kdeconnectd) over the D-Bus session bus with `busctl`, and sends
// texts with `kdeconnect-cli`. Needs Node 22 or later; no packages. See README.md.

"use strict";

const { execFile, spawn } = require("node:child_process");
const draw = require("./dial.js");

const SERVICE = "org.kde.kdeconnect";
const ROOT = "/modules/kdeconnect";
const IFACE = "org.kde.kdeconnect.device";
const RINGING_FOR_AT_MOST = 60_000; // KDE Connect does not say when a call is answered elsewhere
const ARMED_FOR = 3_000;

// ---------- D-Bus through busctl ----------

function run(program, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

/** Calls a method; resolves with the reply's values (an array). */
async function call(path, iface, member, signature = "", ...args) {
  const sig = signature ? [signature, ...args.map(String)] : [];
  const out = await run("busctl", ["--user", "--json=short", "call", SERVICE, path, iface, member, ...sig]);
  return out.trim() ? JSON.parse(out).data : [];
}

/** Reads properties; resolves with { name: value }. */
async function props(path, iface, ...names) {
  const out = await run("busctl", ["--user", "--json=short", "get-property", SERVICE, path, iface, ...names]);
  const values = out.trim().split("\n").map((l) => JSON.parse(l).data);
  return Object.fromEntries(names.map((n, i) => [n, values[i]]));
}

const devicePath = (id, plugin = "") => `${ROOT}/devices/${id}${plugin ? "/" + plugin : ""}`;

// ---------- what we know about the phones ----------

/** id -> name of the paired phones that are connected now. */
let phones = new Map();
/** id -> { battery, ringing, missed, notes } */
const known = new Map();
/** The daemon's unique bus name, to tell its own messages apart. */
let daemonOwner = "";

function phone(id) {
  if (!known.has(id)) known.set(id, { battery: null, network: null, media: null, ringing: null, missed: [], notes: new Map() });
  return known.get(id);
}

/** The phone a control means: by name or id, or the first connected one when blank. */
function resolve(settings) {
  const wanted = String(settings?.phone ?? "").trim().toLowerCase();
  if (!wanted) return phones.keys().next().value ?? null;
  for (const [id, name] of phones) if (name.toLowerCase() === wanted || id.toLowerCase() === wanted) return id;
  return null;
}

async function refreshPhones() {
  try {
    const [names] = await call(ROOT, "org.kde.kdeconnect.daemon", "deviceNames", "bb", true, true);
    phones = new Map(Object.entries(names ?? {}));
    daemonUp = true;
    [daemonOwner] = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner", "s", SERVICE]).then((o) => JSON.parse(o).data);
  } catch (e) {
    if (phones.size) log(`KDE Connect not reachable: ${e.message}`);
    phones = new Map();
    daemonOwner = "";
    daemonUp = false;
  }
  await Promise.all([...phones.keys()].map(loadPhone));
  awayCheck();
  renderAll();
}

async function loadPhone(id) {
  await Promise.all([loadBattery(id), loadNotes(id), loadNetwork(id), loadMedia(id)]);
}

async function loadNetwork(id) {
  try {
    const p = await props(devicePath(id, "connectivity_report"), `${IFACE}.connectivity_report`, "cellularNetworkType", "cellularNetworkStrength");
    phone(id).network = p.cellularNetworkStrength >= 0 ? { type: p.cellularNetworkType, strength: p.cellularNetworkStrength } : null;
  } catch {
    phone(id).network = null; // no SIM, or the plugin is off
  }
}

async function loadBattery(id) {
  try {
    const p = await props(devicePath(id, "battery"), `${IFACE}.battery`, "charge", "isCharging");
    phone(id).battery = { charge: p.charge, charging: p.isCharging };
  } catch {
    phone(id).battery = null; // the battery plugin is off on this phone
  }
}

async function loadNote(id, noteId) {
  try {
    const p = await props(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "appName", "title", "text", "dismissable");
    const notes = phone(id).notes;
    const old = notes.get(noteId);
    notes.delete(noteId); // re-inserted last: the newest is last
    notes.set(noteId, { ...p, at: old?.at ?? Date.now() });
  } catch (e) {
    logOnce(`notification ${noteId}: ${e.message}`);
    phone(id).notes.delete(noteId);
  }
}

async function loadNotes(id) {
  try {
    const [ids] = await call(devicePath(id, "notifications"), `${IFACE}.notifications`, "activeNotifications");
    const notes = phone(id).notes;
    for (const n of [...notes.keys()]) if (!ids.includes(n)) notes.delete(n);
    for (const n of ids) if (!notes.has(n)) await loadNote(id, n);
  } catch (e) {
    logOnce(`notifications of ${phones.get(id) ?? id}: ${e.message}`);
    phone(id).notes.clear();
  }
}

// ---------- events from KDE Connect ----------

let monitor = null;

function startMonitor() {
  const matches = [
    `type='signal',sender='${SERVICE}',path_namespace='${ROOT}'`,
    // KDE Connect closes its call notification when the call is answered or rejected
    "type='method_call',interface='org.freedesktop.Notifications',member='CloseNotification'",
    // KDE Connect started, quit or restarted
    `type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${SERVICE}'`,
  ];
  monitor = spawn("busctl", ["--user", "--json=short", "monitor", ...matches.map((m) => `--match=${m}`)], { stdio: ["ignore", "pipe", "pipe"] });
  let buffer = "";
  monitor.stdout.on("data", (chunk) => {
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
  monitor.stderr.on("data", (d) => log(`busctl monitor: ${String(d).trim()}`));
  monitor.on("error", (e) => log(`cannot run busctl: ${e.message}`));
  monitor.on("exit", () => {
    monitor = null;
    if (!quitting) setTimeout(startMonitor, 3000);
  });
}

function onBusMessage(m) {
  const data = m.payload?.data ?? [];
  if (m.type === "method_call") {
    if (m.sender === daemonOwner) endRinging();
    return;
  }
  if (m.type !== "signal") return;
  if (m.member === "NameOwnerChanged") return void refreshPhones();
  const [, id, plugin, noteId] = (m.path ?? "").match(/^\/modules\/kdeconnect\/devices\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/) ?? [];
  switch (m.member) {
    case "deviceListChanged":
    case "deviceVisibilityChanged":
    case "deviceAdded":
    case "deviceRemoved":
    case "reachableChanged":
    case "pairStateChanged":
    case "pluginsChanged":
      return void refreshPhones();
  }
  if (!id) return;
  if (plugin === "battery" && m.member === "refreshed") {
    phone(id).battery = { charging: data[0], charge: data[1] };
  } else if (plugin === "mprisremote" && m.member === "propertiesChanged") {
    return void loadMedia(id).then(renderAll);
  } else if (plugin === "connectivity_report" && m.member === "refreshed") {
    phone(id).network = data[1] >= 0 ? { type: data[0], strength: data[1] } : null;
  } else if (plugin === "telephony" && m.member === "callReceived") {
    const [event, number, name] = data;
    const who = name || number || "Unknown";
    if (event === "callReceived" || event === "ringing") {
      phone(id).ringing = { who, at: Date.now() };
      setTimeout(() => endRinging(id), RINGING_FOR_AT_MOST + 100);
    } else if (event === "missedCall") {
      phone(id).ringing = null;
      phone(id).missed.push(who);
    }
  } else if (plugin === "notifications" && !noteId) {
    const notes = phone(id).notes;
    if (m.member === "notificationPosted" || m.member === "notificationUpdated") {
      const posted = m.member === "notificationPosted";
      return void loadNote(id, data[0]).then(() => {
        renderAll();
        if (posted) dialsOnNew(id, data[0]);
      });
    }
    if (m.member === "notificationRemoved") notes.delete(data[0]);
    if (m.member === "allNotificationsRemoved") notes.clear();
  } else {
    return;
  }
  renderAll();
}

function endRinging(onlyId) {
  let changed = false;
  for (const [id, p] of known) {
    if (onlyId && id !== onlyId) continue;
    if (p.ringing && (!onlyId || Date.now() - p.ringing.at >= RINGING_FOR_AT_MOST)) {
      p.ringing = null;
      changed = true;
    }
  }
  if (changed) renderAll();
}

// ---------- the keys ----------

/** context -> { action, settings } of the controls on screen */
const controls = new Map();
/** context -> { title, state } last sent, to send only changes */
const shown = new Map();
/** context -> { text, until } a short message on the key */
const notices = new Map();
/** context -> time the quick-text key was armed */
const armed = new Map();
let blinkOn = false;

const short = (s, n = 22) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function look(context, { action, settings }) {
  const notice = notices.get(context);
  if (notice && notice.until > Date.now()) return { title: notice.text, state: false };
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
      if (!notes.length) return { title: settings?.app ? `No ${short(String(settings.app), 12)}\nnotifications` : "No\nnotifications", state: false };
      const [, newest] = notes.at(-1);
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
      if (armed.has(context)) return { title: "Press again\nto send", state: true };
      return { title: null, state: false };
    default:
      return { title: null, state: false };
  }
}

function filtered(p, settings) {
  const app = String(settings?.app ?? "").trim().toLowerCase();
  return [...p.notes].filter(([, n]) => !app || String(n.appName).toLowerCase().includes(app));
}

function render(context) {
  const control = controls.get(context);
  if (!control) return;
  if (control.action === "dial") return renderDial(context);
  const now = look(context, control);
  const before = shown.get(context);
  if (before?.title !== now.title) send({ event: "setTitle", context, title: now.title });
  if (before?.state !== now.state) send({ event: "setState", context, state: now.state });
  shown.set(context, now);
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

function notice(context, text, ms = 2000) {
  notices.set(context, { text, until: Date.now() + ms });
  render(context);
  setTimeout(() => {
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
        return notice(context, "Sent");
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
        await loadNotes(id); // what the phone has now, in case a change went unannounced
        const notes = filtered(phone(id), settings);
        log(`notifications: ${phones.get(id)} has ${phone(id).notes.size}, ${notes.length} shown on ${context}`);
        const newest = notes.findLast(([, n]) => n.dismissable);
        if (!newest) {
          renderAll();
          return notice(context, notes.length ? "Can't dismiss\nthis one" : "Nothing to\ndismiss");
        }
        await call(`${devicePath(id, "notifications")}/${newest[0]}`, `${IFACE}.notifications.notification`, "dismiss");
        phone(id).notes.delete(newest[0]);
        return renderAll();
      }
      case "sms":
        return sms(context, id, settings);
      case "media":
        return await mediaPress(context, id, settings);
    }
  } catch (e) {
    log(`${action}: ${e.message}`);
    notice(context, "Didn't\nwork");
  }
}

async function sms(context, id, settings) {
  const to = String(settings?.to ?? "").trim();
  const message = String(settings?.message ?? "On my way").trim();
  if (!to || !message) return notice(context, "Set a number\nand text");
  if ((settings?.confirm ?? "yes") === "yes" && !armed.has(context)) {
    armed.set(context, Date.now());
    render(context);
    setTimeout(() => {
      armed.delete(context);
      render(context);
    }, ARMED_FOR);
    return;
  }
  armed.delete(context);
  await run("kdeconnect-cli", ["--device", id, "--send-sms", message, "--destination", to], 15_000);
  notice(context, "Text sent");
}

// ---------- phone media ----------

async function loadMedia(id) {
  try {
    const p = await props(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "player", "isPlaying", "title", "artist", "volume");
    phone(id).media = p.player ? { player: p.player, playing: p.isPlaying, title: p.title, artist: p.artist, volume: p.volume } : null;
  } catch {
    phone(id).media = null; // the media plugin is off
  }
}

async function mediaPress(context, id, settings) {
  const action = { next: "Next", previous: "Previous" }[settings?.press] ?? "PlayPause";
  await call(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "sendAction", "s", action);
  setTimeout(() => loadMedia(id).then(renderAll), 400); // in case the phone's answer is slow
}

async function mediaTurn(context, id, settings, ticks) {
  if (settings?.turn === "track") {
    await call(devicePath(id, "mprisremote"), `${IFACE}.mprisremote`, "sendAction", "s", ticks > 0 ? "Next" : "Previous");
    return;
  }
  const path = devicePath(id, "mprisremote");
  const iface = `${IFACE}.mprisremote`;
  const { volume } = await props(path, iface, "volume");
  const next = Math.min(100, Math.max(0, volume + ticks * 5));
  await run("busctl", ["--user", "set-property", SERVICE, path, iface, "volume", "i", String(next)]);
  if (phone(id).media) phone(id).media.volume = next;
  send({ event: "showFeedback", value: next / 100, caption: "Phone volume" });
}

// ---------- away mode ----------
//
// While on, the phone leaving (out of reach, Wi-Fi off) for a while switches HubDeck to a profile
// and can lock the screen; its return switches back. It is remembered in away.json, so it works
// while its key is on another page or profile, and after a restart.

const { readFileSync, writeFileSync } = require("node:fs");
const AWAY_FILE = require("node:path").join(process.env.KDC_STATE_DIR || __dirname, "away.json");
let away = { on: false, settings: {}, phoneId: null, gone: false, before: null };
try {
  away = { ...away, ...JSON.parse(readFileSync(AWAY_FILE, "utf8")) };
} catch {
  // first start
}
let awayTimer = null;
/** True once KDE Connect has answered: its daemon being down is not the phone leaving. */
let daemonUp = false;

function saveAway() {
  try {
    writeFileSync(AWAY_FILE, JSON.stringify(away, null, 2));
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
  } else {
    clearTimeout(awayTimer);
    awayTimer = null;
    away.gone = false;
  }
  saveAway();
  renderAll();
}

/** Called whenever the connected phones change. */
function awayCheck() {
  if (!away.on || !daemonUp || !away.phoneId) return;
  const here = phones.has(away.phoneId);
  if (here) {
    clearTimeout(awayTimer);
    awayTimer = null;
    if (away.gone) comeBack();
  } else if (!away.gone && !awayTimer) {
    const delay = Math.max(1, Number(away.settings?.delay ?? 30)) * 1000;
    awayTimer = setTimeout(goAway, delay);
  }
}

let stateWaiters = [];
function hubdeckState() {
  return new Promise((resolve) => {
    stateWaiters.push(resolve);
    send({ event: "getState" });
    setTimeout(() => resolve(null), 2000);
  });
}

async function goAway() {
  awayTimer = null;
  if (!away.on || phones.has(away.phoneId)) return;
  away.gone = true;
  const profile = String(away.settings?.profile ?? "").trim();
  if (profile) {
    away.before = (await hubdeckState())?.active ?? null;
    send({ event: "switchProfile", profile });
  }
  saveAway();
  renderAll();
  log("away: the phone left");
  if ((away.settings?.lock ?? "yes") === "yes") run("loginctl", ["lock-session"]).catch((e) => log(`away: cannot lock the screen: ${e.message}`));
}

function comeBack() {
  away.gone = false;
  if (String(away.settings?.profile ?? "").trim() && (away.settings?.back ?? "yes") === "yes" && away.before) send({ event: "switchProfile", profile: away.before });
  away.before = null;
  saveAway();
  renderAll();
  log("away: the phone is back");
}

// ---------- the Phone dial ----------
//
// Idle, the dial shows a face (clock, weather or the phone) and turning does a job (volume...).
// A new message from the phone takes the screen: turning goes through the messages, a press
// dismisses the one shown, and after a while untouched the face comes back. The dial holds
// exactly the notifications the phone still has.

const FACES = ["clock", "weather", "status"];
/** context -> { face, mode: "idle" | "message", index, touched, overlay: { uri, until } } */
const dials = new Map();
/** context -> the picture last sent */
const dialShown = new Map();

function dialOf(context, settings) {
  if (!dials.has(context)) {
    const face = FACES.indexOf(settings?.face ?? "clock");
    dials.set(context, { face: face < 0 ? 0 : face, mode: "idle", index: 0, touched: 0, overlay: null });
  }
  return dials.get(context);
}

/** The phone's notifications this dial shows, oldest first. */
function dialNotes(p, settings) {
  const apps = String(settings?.apps ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
  return [...(p?.notes ?? [])].filter(([, n]) => !apps.length || apps.some((a) => String(n.appName).toLowerCase().includes(a)));
}

const popupMs = (settings) => Math.max(3, Number(settings?.popup ?? 10)) * 1000;

function dialPicture(context, { settings }) {
  const d = dialOf(context, settings);
  if (d.overlay && d.overlay.until > Date.now()) return d.overlay.uri;
  const id = resolve(settings);
  const p = id ? phone(id) : null;
  const notes = dialNotes(p, settings);
  if (d.mode === "message" && notes.length && Date.now() - d.touched < popupMs(settings)) {
    d.index = Math.min(Math.max(0, d.index), notes.length - 1);
    return draw.message(notes[d.index][1], d.index, notes.length);
  }
  d.mode = "idle";
  const waiting = notes.length;
  switch (FACES[d.face]) {
    case "weather":
      return draw.weather(weatherFor(settings), { waiting });
    case "status":
      return draw.status(
        { connected: !!p, name: id ? phones.get(id) : String(settings?.phone || "Phone"), battery: p?.battery, network: p?.network, low: Number(settings?.low ?? 20) },
        { waiting },
      );
    default:
      return draw.clock(new Date(), { waiting, hour12: settings?.clock === "12" ? true : settings?.clock === "24" ? false : undefined });
  }
}

function renderDial(context) {
  const control = controls.get(context);
  if (!control) return;
  const uri = dialPicture(context, control);
  if (dialShown.get(context) === uri) return;
  if (!dialShown.has(context)) send({ event: "setTitle", context, title: "" }); // no label over the picture
  dialShown.set(context, uri);
  send({ event: "setImage", context, image: uri });
}

function dialOverlay(context, uri, ms = 1500) {
  const d = dials.get(context);
  if (!d) return;
  d.overlay = { uri, until: Date.now() + ms };
  renderDial(context);
}

/** A new notification arrived: dials that show its app switch to it. */
function dialsOnNew(id, noteId) {
  for (const [context, { action, settings }] of controls) {
    if (action !== "dial" || resolve(settings) !== id) continue;
    const notes = dialNotes(phone(id), settings);
    const at = notes.findIndex(([n]) => n === noteId);
    if (at < 0) continue;
    Object.assign(dialOf(context, settings), { mode: "message", index: at, touched: Date.now(), overlay: null });
    renderDial(context);
  }
}

async function dialTurn(context, { settings }, ticks) {
  const d = dialOf(context, settings);
  const id = resolve(settings);
  const notes = dialNotes(id ? phone(id) : null, settings);
  if (d.mode === "message" && notes.length) {
    d.index = (((d.index + Math.sign(ticks)) % notes.length) + notes.length) % notes.length;
    d.touched = Date.now();
    return renderDial(context);
  }
  switch (settings?.turn ?? "volume") {
    case "volume":
      return systemVolume(context, ticks);
    case "phonevolume":
      return phoneVolume(context, id, ticks);
    case "face":
      d.face = (((d.face + Math.sign(ticks)) % FACES.length) + FACES.length) % FACES.length;
      return renderDial(context);
    case "messages":
      if (!notes.length) return dialOverlay(context, draw.notice("No messages"));
      Object.assign(d, { mode: "message", index: notes.length - 1, touched: Date.now() });
      return renderDial(context);
  }
}

async function dialPress(context, { settings }) {
  const d = dialOf(context, settings);
  const id = resolve(settings);
  const notes = dialNotes(id ? phone(id) : null, settings);
  try {
    if (d.mode === "message" && notes.length) {
      const [noteId, note] = notes[Math.min(d.index, notes.length - 1)];
      if (!note.dismissable) return dialOverlay(context, draw.notice("The phone keeps this one"));
      await call(`${devicePath(id, "notifications")}/${noteId}`, `${IFACE}.notifications.notification`, "dismiss");
      phone(id).notes.delete(noteId);
      d.touched = Date.now();
      d.index = Math.max(0, d.index - 1);
      return renderAll();
    }
    // messages waiting: a press shows them, newest first
    if (notes.length) {
      Object.assign(d, { mode: "message", index: notes.length - 1, touched: Date.now() });
      return renderDial(context);
    }
    switch (settings?.press ?? "face") {
      case "face":
        d.face = (d.face + 1) % FACES.length;
        return renderDial(context);
      case "playpause":
        return playPause(context);
      case "ring":
        if (!id) return dialOverlay(context, draw.notice("No phone connected"));
        await call(devicePath(id, "findmyphone"), `${IFACE}.findmyphone`, "ring");
        return dialOverlay(context, draw.notice("Ringing your phone…"), 2000);
    }
  } catch (e) {
    log(`dial: ${e.message}`);
    dialOverlay(context, draw.notice("That didn't work"));
  }
}

// turns come faster than wpctl answers: add them up and send one change at a time
let volumeBusy = false;
let volumeTicks = 0;
async function systemVolume(context, ticks) {
  volumeTicks += ticks;
  if (volumeBusy) return;
  volumeBusy = true;
  try {
    while (volumeTicks) {
      const t = volumeTicks;
      volumeTicks = 0;
      const step = `${Math.abs(t) * 2}%${t > 0 ? "+" : "-"}`;
      await run("wpctl", ["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", step]);
    }
    const out = await run("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"]);
    const v = Number(out.match(/([\d.]+)/)?.[1] ?? 0);
    dialOverlay(context, draw.value(v, /MUTED/.test(out) ? "Muted" : "Volume"));
  } catch (e) {
    logOnce(`volume: ${e.message}`);
    dialOverlay(context, draw.notice("Can't change the volume (wpctl)"));
  } finally {
    volumeBusy = false;
  }
}

async function phoneVolume(context, id, ticks) {
  if (!id) return dialOverlay(context, draw.notice("No phone connected"));
  const path = devicePath(id, "mprisremote");
  const iface = `${IFACE}.mprisremote`;
  try {
    const { volume } = await props(path, iface, "volume");
    const next = Math.min(100, Math.max(0, volume + ticks * 5));
    await run("busctl", ["--user", "set-property", SERVICE, path, iface, "volume", "i", String(next)]);
    dialOverlay(context, draw.value(next / 100, "Phone volume"));
  } catch (e) {
    logOnce(`phone volume: ${e.message}`);
    dialOverlay(context, draw.notice("Nothing playing on the phone"));
  }
}

/** Play/pause the computer's player: the one playing, else the first. */
async function playPause(context) {
  const list = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames"]).catch(() => "");
  const names = list ? JSON.parse(list).data[0] : [];
  const players = names.filter((n) => n.startsWith("org.mpris.MediaPlayer2.") && !n.includes("kdeconnect"));
  if (!players.length) return dialOverlay(context, draw.notice("Nothing to play"));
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

// ---------- weather, from Open-Meteo (free, no account) ----------

const GEOCODING = process.env.KDC_GEOCODING_URL ?? "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST = process.env.KDC_FORECAST_URL ?? "https://api.open-meteo.com/v1/forecast";
const WEATHER_EVERY = 15 * 60_000;
/** "place|units" -> { place, where, current, error, at, loading } */
const weathers = new Map();

/**
 * The dial's place: HubDeck's city search stores `Name|lat|lon`; a HubDeck without the search
 * gives the name typed (and dials set up before the search keep theirs in `city`).
 */
function placeOf(settings) {
  const value = String(settings?.place || settings?.city || "").trim();
  const [name, lat, lon] = value.split("|");
  const at = { latitude: Number(lat), longitude: Number(lon) };
  return lat !== undefined && Number.isFinite(at.latitude) && Number.isFinite(at.longitude) ? { name: name.trim(), where: at } : { name: value, where: null };
}

function weatherFor(settings) {
  const { name, where } = placeOf(settings);
  if (!name && !where) return { error: "Search for a city in the dial's settings" };
  const units = settings?.units === "imperial" ? "imperial" : "metric";
  const key = `${where ? `${where.latitude},${where.longitude}` : name.toLowerCase()}|${units}`;
  const w = weathers.get(key);
  if (!w?.loading && (!w || Date.now() - w.at > (w.error ? 60_000 : WEATHER_EVERY))) loadWeather(key, name, where, units);
  return w?.current || w?.error ? w : null;
}

async function loadWeather(key, city, picked, units) {
  const old = weathers.get(key);
  weathers.set(key, { ...old, loading: true });
  try {
    let place = old?.place ?? (picked ? city : undefined);
    let where = old?.where ?? picked;
    if (!where) {
      const hit = await findPlace(city);
      where = { latitude: hit.latitude, longitude: hit.longitude };
      // short enough for the bottom of the round screen: the region only when it was typed
      const byRegion = city.includes(",") && hit.admin1 && city.toLowerCase().includes(hit.admin1.toLowerCase().slice(0, 3));
      place = [hit.name, byRegion ? hit.admin1 : hit.country].filter(Boolean).join(", ");
    }
    const unit = units === "imperial" ? "&temperature_unit=fahrenheit" : "";
    const f = await fetchJson(
      `${FORECAST}?latitude=${where.latitude}&longitude=${where.longitude}&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto${unit}`,
    );
    const current = {
      temperature: f.current.temperature_2m,
      code: f.current.weather_code,
      day: !!f.current.is_day,
      high: f.daily.temperature_2m_max[0],
      low: f.daily.temperature_2m_min[0],
      unit: units === "imperial" ? "F" : "C",
    };
    weathers.set(key, { place, where, current, at: Date.now() });
  } catch (e) {
    logOnce(`weather for ${city}: ${e.message}`);
    // keep showing the last weather if there was one
    const why = e.message.startsWith("No place") ? `${e.message}. Try adding the country, e.g. "Paris, France"` : "No weather right now";
    weathers.set(key, { ...old, error: old?.current ? undefined : why, at: Date.now(), loading: false });
  }
  renderAll();
}

/**
 * A typed place: "Springfield" is the best-known Springfield; "Springfield, Illinois" or
 * "Paris, US" narrows it by region, country or country code.
 */
async function findPlace(typed) {
  const [name, ...rest] = typed.split(",").map((s) => s.trim()).filter(Boolean);
  const geo = await fetchJson(`${GEOCODING}?count=10&format=json&name=${encodeURIComponent(name ?? "")}`);
  const hits = geo.results ?? [];
  const wanted = rest.map((s) => s.toLowerCase());
  const matches = (h) => wanted.every((w) => [h.admin1, h.admin2, h.country, h.country_code].some((v) => String(v ?? "").toLowerCase().startsWith(w)));
  const hit = hits.find(matches);
  if (!hit) throw new Error(`No place called ${typed}`);
  return hit;
}

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// the clock, the pop-up running out, the volume ring fading
setInterval(() => {
  for (const [context, { action }] of controls) if (action === "dial") renderDial(context);
}, 1000);

// ---------- HubDeck ----------

const { HUBDECK_PORT: port, HUBDECK_PLUGIN: pluginId, HUBDECK_TOKEN: token } = process.env;
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let quitting = false;

function send(message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function log(message) {
  send({ event: "log", message: `kdeconnect: ${message}` });
}

const logged = new Set();
/** Logs a problem the first time it happens, not on every refresh. */
function logOnce(message) {
  if (logged.has(message)) return;
  logged.add(message);
  log(message);
}

ws.onopen = () => {
  send({ event: "register", plugin: pluginId, token });
  startMonitor();
  refreshPhones();
  setInterval(refreshPhones, 60_000); // in case a change went unannounced
};

ws.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  switch (m.event) {
    case "willAppear":
      controls.set(m.context, { action: m.action, settings: m.settings ?? {} });
      if (m.action === "away" && away.on) {
        away.settings = m.settings ?? {}; // its settings changed while on
        saveAway();
      }
      shown.delete(m.context);
      dialShown.delete(m.context);
      if (m.action === "dial") dials.delete(m.context); // settings changed: start from its face
      render(m.context);
      break;
    case "willDisappear":
      controls.delete(m.context);
      shown.delete(m.context);
      dialShown.delete(m.context);
      break;
    case "keyDown": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      if (m.action === "dial") dialPress(m.context, control);
      else press(m.context, control);
      break;
    }
    case "dialRotate": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      if (m.action === "dial") dialTurn(m.context, control, m.ticks);
      else if (m.action === "media") {
        const id = resolve(control.settings);
        if (!id) break;
        mediaTurn(m.context, id, control.settings, m.ticks).catch((e) => log(`media: ${e.message}`));
      }
      break;
    }
    case "state": {
      const waiting = stateWaiters;
      stateWaiters = [];
      for (const resolve of waiting) resolve(m.state);
    }
    case "error":
      console.error(m.message);
      break;
  }
};

// HubDeck closed the connection: quit, it starts the plugin again next time
ws.onclose = () => {
  quitting = true;
  monitor?.kill();
  process.exit(0);
};
