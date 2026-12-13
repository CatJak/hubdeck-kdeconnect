// HubDeck plugin for KDE Connect: ring the phone, its battery, incoming calls, its clipboard,
// its notifications and quick texts, on deck keys.
//
// Talks to the KDE Connect daemon (kdeconnectd) over the D-Bus session bus with `busctl`, and sends
// texts with `kdeconnect-cli`. Needs Node 22 or later; no packages. See README.md.

"use strict";

const { execFile, spawn } = require("node:child_process");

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
  if (!known.has(id)) known.set(id, { battery: null, ringing: null, missed: [], notes: new Map() });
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
    [daemonOwner] = await run("busctl", ["--user", "--json=short", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner", "s", SERVICE]).then((o) => JSON.parse(o).data);
  } catch (e) {
    if (phones.size) log(`KDE Connect not reachable: ${e.message}`);
    phones = new Map();
    daemonOwner = "";
  }
  await Promise.all([...phones.keys()].map(loadPhone));
  renderAll();
}

async function loadPhone(id) {
  await Promise.all([loadBattery(id), loadNotes(id)]);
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
      return void loadNote(id, data[0]).then(renderAll);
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
      shown.delete(m.context);
      render(m.context);
      break;
    case "willDisappear":
      controls.delete(m.context);
      shown.delete(m.context);
      break;
    case "keyDown": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      press(m.context, control);
      break;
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
