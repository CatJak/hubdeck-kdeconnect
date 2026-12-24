// The keys' own work (texts, the clipboard, volumes), what HubDeck sends when, and what becomes of
// errors: `npm test -- actions`.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, run, sleep, until, root } from "./bench.mjs";

const RING = { event: "keyDown", action: "dial", settings: { press: "ring" } };
/** What was sent for a control, of one kind; `since`: only what came after that moment. */
const sentTo = (b, context, event, since = 0) => b.sent.filter((m) => m.context === context && m.event === event && m.at > since);
/** A stand-in for kdeconnect-cli that keeps a list of what it was asked: one line a call. */
const cli = (then = "") => `#!/bin/sh\nfor a; do printf '%s|' "$a"; done >> "$HOME/texts"\necho >> "$HOME/texts"\n${then}\n`;
const texts = (b) => b.read("texts").trim().split("\n").filter(Boolean);
/** Code that runs in the plugin before its own, given as NODE_OPTIONS: it breaks things the tests want broken. */
const broken = (code) => {
  const file = join(mkdtempSync(join(tmpdir(), "kdc-")), "broken.cjs");
  writeFileSync(file, code);
  return { NODE_OPTIONS: `--require ${file}` };
};
/** A turn of a control so many clicks, one by one, `gap` ms apart. */
const turns = async (b, context, n, gap = 0) => {
  for (let i = 0; i < Math.abs(n); i++) {
    b.turn(context, Math.sign(n));
    if (gap) await sleep(gap);
  }
};

// ---- texts ----

test("a text that can't be sent says so, and the plugin goes on", { bin: { "kdeconnect-cli": cli("exit 1") } }, async (b) => {
  b.put("keys.0", "sms", { to: "+15551234", message: "On my way", confirm: "no" });
  b.put("keys.1", "ring");
  await sleep(300);
  b.press("keys.0");
  await b.title("keys.0", "Didn't\nwork");
  b.press("keys.1");
  await b.called("ring");
  assert.deepEqual(b.exits, []);
  assert.ok(!b.logs.some((l) => /On my way|15551234/.test(l)), `neither the text nor the number is in HubDeck's log: ${b.logs}`);
});

test("a number typed with spaces is one number, and what is no number is not sent to", { bin: { "kdeconnect-cli": cli() } }, async (b) => {
  const asked = [
    ["+1 555 123-4567", "+15551234567"],
    ["(+48)\u00a0601.234\u2013567", "+48601234567"],
    ["*31# 555 1234", "*31#5551234"],
    ["\u202a+44 20 7946 0958\u202c", "+442079460958"],
    ["+44 (0)20 7946 0958", "+442079460958"],
    ["0044 (0) 7911 123456", "00447911123456"],
  ];
  for (const [i, [to]] of asked.entries()) b.put(`keys.${i}`, "sms", { to, message: "Hi", confirm: "no" });
  const refused = ["555+1234", "+", "( )", "--help", "555 1234, 555 5678", "1234 5678 8765 4321", "601 234 567 602 345 678", "Mum"];
  for (const [i, to] of refused.entries()) b.put(`keys.${i + 6}`, "sms", { to, message: "Hi", confirm: "no" });
  await sleep(300);
  for (const [i, [, to]] of asked.entries()) {
    b.press(`keys.${i}`);
    await until(() => texts(b).length === i + 1, `text ${i + 1}`);
    assert.match(texts(b)[i], new RegExp(`--destination=${to.replace(/[+*]/g, "\\$&")}\\|$`));
  }
  for (const [i, to] of refused.entries()) {
    b.press(`keys.${i + 6}`);
    await b.title(`keys.${i + 6}`, "Check the\nnumber").catch((e) => assert.fail(`${to}: ${e.message}`));
  }
  assert.equal(texts(b).length, asked.length);
});

test("a text is sent only when the phone can take it, and what is said is true", { bin: { "kdeconnect-cli": cli() } }, async (b) => {
  b.put("keys.0", "sms", { to: "5551234", message: "Hi", confirm: "no" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Sent to\nphone");
  b.phone("smsplugin 0");
  await sleep(100);
  b.press("keys.0");
  await b.title("keys.0", "SMS is off in\nKDE Connect");
  b.phone("lost 1");
  await sleep(100);
  b.press("keys.0");
  await b.title("keys.0", "Pixel\noffline");
  assert.equal(texts(b).length, 1, "only the first was sent");
});

test("a text is sent when KDE Connect can't say whether the phone takes it", { bin: { "kdeconnect-cli": cli(), busctl: `#!/bin/sh\ncase "$*" in *hasPlugin*|*isReachable*) exit 1 ;; esac\nPATH=\${PATH#*:}\nexec busctl "$@"\n` } }, async (b) => {
  b.put("keys.0", "sms", { to: "5551234", message: "Hi", confirm: "no" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Sent to\nphone");
  assert.equal(texts(b).length, 1);
});

test("while a text is on its way the key says so, and more presses don't send it again", { bin: { "kdeconnect-cli": cli("sleep 1") } }, async (b) => {
  b.put("keys.0", "sms", { to: "5551234", message: "Hi" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Press again\nto send");
  b.press("keys.0");
  await b.title("keys.0", "Sending…");
  for (let i = 0; i < 4; i++) {
    b.press("keys.0");
    await sleep(100);
  }
  await b.title("keys.0", "Sent to\nphone");
  await sleep(300);
  assert.equal(texts(b).length, 1);
});

test("a text armed anew stays armed for its own three seconds, and says so at once", {}, async (b) => {
  b.put("keys.0", "sms", { to: "5551234", message: "Hi" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Press again\nto send");
  b.press("keys.0");
  await b.title("keys.0", "Sent to\nphone");
  await sleep(600);
  b.press("keys.0"); // while "Sent to phone" is still there
  await b.title("keys.0", "Press again\nto send", 1000);
  const armed = Date.now();
  await b.title("keys.0", null);
  assert.ok(Date.now() - armed >= 2700, `disarmed after ${Date.now() - armed} ms`);
});

test("another profile's text on the same key is not armed by the one before", { bin: { "kdeconnect-cli": cli() } }, async (b) => {
  b.put("keys.0", "sms", { to: "5551234", message: "To Mum" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Press again\nto send");
  b.put("keys.0", "sms", { to: "5555678", message: "To the boss" }); // as HubDeck says it: no willDisappear between
  b.press("keys.0");
  await sleep(700);
  assert.deepEqual(texts(b), []);
  assert.equal(b.titles["keys.0"], "Press again\nto send");
});

// ---- what a key says ----

test("a second message on a key stays its own two seconds", {}, async (b) => {
  b.put("keys.0", "clipboard");
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Sent\n(text only)");
  await sleep(1200);
  b.press("keys.0");
  await until(() => b.calls("sendClipboard").length === 2, "the second press");
  const second = Date.now();
  await b.title("keys.0", null);
  assert.ok(Date.now() - second >= 1700, `gone after ${Date.now() - second} ms`);
});

test("a title is cut between whole characters, and HubDeck can read and draw whatever comes", {}, async (b) => {
  b.put("keys.0", "media");
  const family = "👨‍👩‍👧‍👦";
  await sleep(300);
  for (const [title, shown] of [
    ["Fourteen chars🎵🎵 and more", "Fourteen chars🎵…"],
    ["🇵🇱".repeat(17), "🇵🇱".repeat(15) + "…"],
    [family.repeat(17), family.repeat(15) + "…"],
    ["e\u0301".repeat(17), "e\u0301".repeat(15) + "…"],
    [family.repeat(16), family.repeat(16)],
  ]) {
    b.phone(`media 1 ${title}|Band`);
    await b.title("keys.0", `${shown}\nBand`);
  }
  // half an emoji and a bell, which no JSON reader and no picture takes
  b.put("keys.1", "ring", { phone: "Mum\ud83d\u0007's" });
  b.press("keys.1");
  await b.title("keys.1", "Mum\ufffd's\noffline");
  for (const { raw } of b.sent) assert.ok(!/\\ud[89a-f]/i.test(raw), `half a character in ${raw.slice(0, 200)}`);
});

test("a song called {time} is not HubDeck's clock", {}, async (b) => {
  b.put("keys.0", "media");
  await sleep(300);
  b.phone("media 1 {time} {cpu}|{song}");
  await until(() => b.titles["keys.0"]?.includes("time"), "the title");
  assert.doesNotMatch(b.titles["keys.0"], /\{\w+\}/);
  assert.equal(b.titles["keys.0"].replace(/\p{Cf}/gu, ""), "{time} {cpu}\n{song}", "it reads as it is");
});

// ---- volumes ----

test("quick turns add up on the phone's volume, on the dial and on a knob", {}, async (b) => {
  b.phone("lag 0.7");
  b.phone("media 1 Song|Band");
  b.put("dial", "dial", { turn: "phonevolume" });
  b.put("knobs.0", "media", {});
  await sleep(500);
  await turns(b, "dial", 4, 120);
  await until(() => b.calls("phonevolume").at(-1) === "phonevolume 70", () => `70, asked for ${b.calls("phonevolume")}`);
  await b.shows("dial", "Phone volume");
  assert.match(b.words("dial"), /\b70\b/);
  // the knob goes on from there, though the phone may still say less
  await turns(b, "knobs.0", -2, 60);
  await until(() => b.calls("phonevolume").at(-1) === "phonevolume 60", () => `60, asked for ${b.calls("phonevolume")}`);
  await until(() => b.feedback.at(-1)?.value === 0.6, "the ring for the knob");
  assert.equal(b.feedback.at(-1).caption, "Phone volume");
});

test("the phone's volume is read anew once turning has stopped", {}, async (b) => {
  b.phone("media 1 Song|Band");
  b.put("knobs.0", "media", {});
  await sleep(500);
  b.turn("knobs.0", 1);
  await b.called("phonevolume 55");
  await sleep(300);
  b.phone("volumeis 20"); // with its own buttons
  await sleep(3000);
  b.turn("knobs.0", 1);
  await b.called("phonevolume 25");
});

test("with nothing playing on the phone, turning its volume says so", {}, async (b) => {
  b.put("dial", "dial", { turn: "phonevolume" });
  b.put("knobs.0", "media", {});
  await sleep(500);
  b.turn("dial", 1);
  await b.shows("dial", "Nothing playing");
  b.turn("knobs.0", 1);
  await until(() => b.feedback.length, "a word for the knob");
  assert.equal(b.feedback[0].caption, "Nothing playing on the phone");
  assert.equal(b.feedback[0].value, undefined);
  assert.deepEqual(b.calls("phonevolume"), []);
});

const hangs = { bin: { wpctl: `#!/bin/sh\nif [ -f "$HOME/hang" ]; then sleep 1.5; [ -f "$HOME/fail" ] && exit 1; fi\nPATH=\${PATH#*:}\nexec wpctl "$@"\n` } };
test("clicks made while the volume hung are not played out later", hangs, async (b) => {
  b.put("dial", "dial");
  await sleep(500);
  const volume = () => Number(b.read("volume").trim() || 0.4);
  for (const fail of [true, false]) {
    const before = volume();
    writeFileSync(join(b.dir, "hang"), "");
    if (fail) writeFileSync(join(b.dir, "fail"), "");
    const asked = Date.now();
    b.turn("dial", 1);
    await sleep(fail ? 1000 : 200); // when it fails, clicks made just before go too
    await turns(b, "dial", 10);
    await sleep(200);
    unlinkSync(join(b.dir, "hang"));
    if (fail) await b.shows("dial", "Can't change");
    else {
      await until(() => volume() !== before, "the volume to change");
      await sleep(500);
    }
    const after = fail ? before : before + 0.02; // the click it was asked for came through, the old ones did not
    assert.ok(Math.abs(volume() - after) < 0.001, `${volume()}, not ${after}, after ${Date.now() - asked} ms`);
    b.turn("dial", 1);
    await until(() => Math.abs(volume() - after) > 0.001, "the next click");
    await sleep(300);
    assert.ok(Math.abs(volume() - after - 0.02) < 0.001, `the next click alone: ${after} -> ${volume()}`);
    if (fail) unlinkSync(join(b.dir, "fail"));
  }
});

// ---- what HubDeck sends when ----

test("a release that comes after the control left is no press and brings nothing back", {}, async (b) => {
  b.put("dial", "dial", { press: "ring" });
  await b.shows("dial", ":");
  b.event("keyDown", "dial");
  await b.called("ring");
  b.gone("dial");
  await sleep(100);
  const left = Date.now();
  b.event("keyUp", "dial");
  await sleep(1300); // the clock's ring moves every second
  assert.equal(b.calls("ring").length, 1);
  assert.deepEqual(sentTo(b, "dial", "setImage", left), []);
  // and one whose press was never heard
  b.event("keyUp", "dial");
  await sleep(300);
  assert.equal(b.calls("ring").length, 1);
});

test("a release alone is a press on a dial that is there (HubDeck 0.2.5 with a hold bound)", {}, async (b) => {
  b.put("dial", "dial", { press: "ring" });
  await b.shows("dial", ":");
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%"); // the phone is there to be rung
  b.event("keyUp", "dial");
  await until(() => b.calls("ring").length === 1, "the press");
  b.press("dial");
  await until(() => b.calls("ring").length === 2, "a press with both");
  await sleep(300);
  assert.equal(b.calls("ring").length, 2);
});

test("an action run on no control does its work and leaves nothing behind", { env: { KDC_DEBUG: "1" } }, async (b) => {
  await sleep(500);
  b.phone("notify m1 Messages Mum|Hello"); // a message nobody could see there does not take the press
  await sleep(500);
  const context = "run.io.github.catjak.kdeconnect/dial";
  for (let i = 1; i <= 2; i++) {
    b.tell({ ...RING, context });
    b.tell({ ...RING, event: "keyUp", context });
    await until(() => b.calls("ring").length === i, `press ${i}`);
    // the phone has it before the plugin has the phone's answer: the press is over only then
    await until(() => b.logs.filter((l) => l.includes(`dial ${context}: press done`)).length === i, `the end of press ${i}`);
  }
  b.tell({ event: "dialRotate", action: "dial", context: "run.p-main/dial", settings: {}, ticks: 2 });
  await until(() => b.read("volume").trim() === "0.44", "the turn");
  b.tell({ event: "keyDown", action: "ring", context: "run.p-main/keys.3", settings: {} });
  await until(() => b.calls("ring").length === 3, "a key's action");
  await sleep(700);
  assert.deepEqual(b.sent.filter((m) => m.context), [], "no pictures and no titles");
  assert.deepEqual(b.calls("dismiss"), []);
  // its state is forgotten too
  b.tell({ ...RING, context });
  await until(() => b.logs.filter((l) => l.includes(`dial ${context}: press, before: no state yet`)).length === 3, () => `a fresh start each time: ${b.logs.filter((l) => l.includes("before:"))}`);
});

test("a dial's action works where there is no screen, and no pictures go there", {}, async (b) => {
  for (const context of ["knobs.4", "dial:hold", "dial:double"]) b.put(context, "dial", { press: "ring" });
  b.put("dial", "dial");
  b.put("dial.1", "dial");
  await b.shows("dial", ":");
  await b.shows("dial.1", ":");
  b.phone("notify m1 Messages Mum|Hello");
  await b.shows("dial", "Mum");
  // no message is dismissed by a press where none is seen
  for (const [i, context] of ["knobs.4", "dial:hold", "dial:hold", "dial:double"].entries()) {
    b.event("keyDown", context);
    await until(() => b.calls("ring").length === i + 1, `the press on ${context}`);
  }
  b.turn("knobs.4", 1);
  await until(() => b.read("volume").trim() === "0.42", "the volume");
  await sleep(500);
  for (const context of ["knobs.4", "dial:hold", "dial:double"]) assert.deepEqual(sentTo(b, context, "setImage"), [], context);
  assert.deepEqual(b.calls("dismiss"), []);
});

test("a turn that HubDeck sends as a turn while pressed (its swap setting) is no press", {}, async (b) => {
  b.phone("media 1 Song|Band");
  b.put("dial", "dial", { press: "ring" });
  b.put("knobs.0", "media", {});
  await b.shows("dial", ":");
  for (const context of ["dial", "knobs.0"]) {
    b.event("keyDown", context);
    b.turn(context, 1);
    await sleep(100);
    b.turn(context, 1);
    await sleep(450);
    b.event("keyUp", context);
  }
  await until(() => b.read("volume").trim() === "0.44", "the computer's volume");
  await until(() => b.calls("phonevolume").at(-1) === "phonevolume 60", "the phone's volume");
  await sleep(300);
  assert.deepEqual([b.calls("ring"), b.calls("media")], [[], []]);
  // a real press, held and let go, and one that is turned later on
  b.event("keyDown", "dial");
  await b.called("ring");
  b.turn("dial", 1);
  await sleep(100);
  b.event("keyUp", "dial");
  b.press("knobs.0");
  await b.called("media PlayPause");
  await sleep(300);
  assert.deepEqual([b.calls("ring").length, b.calls("media").length], [1, 1]);
});

test("a press counts though the dial clicks as it is pushed, and is for the message shown then", {}, async (b) => {
  b.phone("media 1 Song|Band");
  for (const n of [1, 2, 3]) b.phone(`notify ${n} Messages Mum${n}|words ${n}`);
  b.put("dial", "dial", { press: "ring", popup: "30" });
  b.put("knobs.0", "media", {});
  await b.shows("dial", "3 new");
  b.press("dial");
  await b.shows("dial", "words 3");
  await sleep(200);
  const click = async (context, gap) => {
    b.event("keyDown", context);
    await sleep(gap);
    b.turn(context, -1);
    await sleep(120);
    b.event("keyUp", context);
  };
  await click("dial", 20);
  await b.called("dismiss 3");
  await b.shows("dial", "words 2");
  await sleep(100);
  await click("dial", 0);
  await b.called("dismiss 2");
  await click("knobs.0", 20);
  await b.called("media PlayPause");
  await sleep(500);
  assert.deepEqual([b.calls("dismiss").length, b.calls("media").length], [2, 1]);
});

test("with HubDeck's swap setting, a press soon after a turn counts once", {}, async (b) => {
  for (const n of [1, 2, 3]) b.phone(`notify ${n} Messages Mum${n}|words ${n}`);
  b.put("dial", "dial", { popup: "30" });
  await b.shows("dial", "3 new");
  b.press("dial");
  await b.shows("dial", "words 3");
  await sleep(200);
  for (const held of [0, 90]) {
    // as its engine sends them: a turn begins, a press comes before it is over, and the turn's end
    b.event("keyDown", "dial");
    b.turn("dial", held ? 1 : -1);
    await sleep(150);
    b.event("keyDown", "dial");
    await sleep(held);
    b.event("keyUp", "dial");
    await sleep(350);
    b.event("keyUp", "dial");
    await sleep(400);
    assert.equal(b.calls("dismiss").length, held ? 2 : 1, JSON.stringify(b.calls("dismiss")));
  }
});

// ---- errors ----

test("what HubDeck answers to a mistake is in its log, and not over and over", { hubdeck: (m, b) => m.event === "log" && b.tell({ event: "error", message: 'unknown event "log"' }) }, async (b) => {
  b.tell({ event: "error", message: "no such profile" });
  await until(() => b.logs.some((l) => l.includes("no such profile")), "the answer in the log");
  await sleep(500);
  assert.ok(b.logs.length <= 5, `${b.logs.length} lines`);
});

test("away mode's profile that isn't there is named in HubDeck's log", { hubdeck: (m, b) => m.event === "switchProfile" && b.tell({ event: "error", message: "no such profile" }) }, async (b) => {
  b.put("keys.0", "away", { delay: 1, profile: "Holiday", lock: "no" });
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Away mode\non");
  b.phone("reachable 0");
  await until(() => b.logs.some((l) => l.includes("no such profile") && l.includes("Holiday")), () => `the name; the log: ${b.logs}`, 6000);
});

const stray = broken(`
  process.on("SIGUSR2", () => Promise.reject(new Error("a stray one")));
  process.on("SIGHUP", () => { throw new Error("a thrown one"); });
`);
test("a stray error is put on record and doesn't end the plugin", { env: stray }, async (b) => {
  b.put("keys.0", "ring");
  await sleep(300);
  for (const [signal, words] of [["SIGUSR2", "a stray one"], ["SIGHUP", "a thrown one"]]) {
    for (let i = 0; i < 3; i++) {
      b.plugin.kill(signal);
      await sleep(50);
    }
    await until(() => b.logs.some((l) => l.includes(words)), `"${words}" in HubDeck's log`);
    await until(() => b.read("errors.log").includes(words), `"${words}" in errors.log`);
    assert.equal(b.logs.filter((l) => l.includes(words)).length, 1, "once");
  }
  assert.match(b.read("errors.log"), /broken\.cjs:\d+/, "with where it came from");
  assert.equal(b.read("debug.log"), "", "and the debug log was off");
  b.press("keys.0");
  await b.called("ring");
  assert.deepEqual(b.exits, []);
});

test("a plugin that can't start leaves the reason in errors.log", {}, async (b) => {
  const dir = mkdtempSync(join(tmpdir(), "kdc-"));
  const plugin = spawn(process.execPath, [join(root, "plugin.js")], { env: { ...process.env, ...broken("delete globalThis.WebSocket;"), KDC_STATE_DIR: dir, HUBDECK_PORT: "9" }, stdio: "ignore" });
  const code = await new Promise((r) => plugin.on("exit", r));
  assert.equal(code, 1);
  assert.match(readFileSync(join(dir, "errors.log"), "utf8"), /node v\d+[\s\S]*WebSocket is not defined/);
  assert.deepEqual(b.exits, []);
});

const noClock = broken(`
  const draw = require(${JSON.stringify(join(root, "dial.js"))});
  const clock = draw.clock;
  draw.clock = (now, how) => { if (how.hour12) throw new Error("this clock can't be drawn"); return clock(now, how); };
`);
test("a picture that can't be drawn stops neither the plugin nor the other controls", { env: noClock }, async (b) => {
  b.put("dial", "dial", { clock: "12" });
  b.put("dial.1", "dial", { clock: "24" });
  b.put("keys.0", "battery");
  await b.shows("dial.1", ":");
  const now = Date.now();
  await until(() => sentTo(b, "dial.1", "setImage", now + 1000).length, "the other dial to go on");
  b.phone("battery 55 0");
  await b.title("keys.0", "55%");
  assert.deepEqual(b.exits, []);
  assert.equal(b.logs.filter((l) => l.includes("this clock can't be drawn")).length, 1, "said once");
});

test("the debug log gives every setting that is a choice", { env: { KDC_DEBUG: "1" } }, async (b) => {
  const { params } = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).actions.find((a) => a.id === "dial");
  const choices = params.filter((p) => ["select", "number"].includes(p.type));
  assert.ok(choices.some((p) => p.key === "scrollaxis"));
  b.put("dial", "dial", { ...Object.fromEntries(choices.map((p) => [p.key, p.default])), picture: "/home/me/secret.png", phone: "My phone", unheard: "of" });
  await until(() => b.logs.some((l) => l.includes("settings: ")), "the settings");
  const line = b.logs.find((l) => l.includes("settings: "));
  for (const p of choices) assert.ok(line.includes(` ${p.key}=${p.default}`), `${p.key} in ${line}`);
  assert.ok(line.includes("picture:set") && line.includes("phone:set") && line.endsWith("other keys: unheard"), line);
  assert.doesNotMatch(line, /secret|My phone/);
});

// ---- scrolling ----

const clicks = (b) => {
  const file = join(b.dir, "scroll.bin");
  const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  let sum = 0;
  for (let at = 0; at + 24 <= bytes.length; at += 24) if (bytes.readUInt16LE(at + 16) === 2) sum += bytes.readInt32LE(at + 20);
  return sum;
};
/** python3 for the plugin: it does `first`, then the real one runs. */
const python = (first) => ({ bin: { python3: `#!/bin/sh\necho start >> "$HOME/starts"\n${first}\nPATH=\${PATH#*:}\nexec python3 "$@"\n` } });

test("turns made while the scroll helper starts slowly don't come all at once later", python("sleep 2"), async (b) => {
  b.put("dial", "dial", { turn: "scroll" });
  await sleep(300);
  await turns(b, "dial", 30);
  for (let i = 0; i < 40 && !clicks(b); i++) {
    await sleep(200);
    b.turn("dial", 1);
  }
  await sleep(300);
  const first = clicks(b);
  assert.ok(first >= 1 && first <= 12, `${first} clicks: the last turns, not the 30 before them`);
  b.turn("dial", 2);
  await until(() => clicks(b) === first + 2, "the next turn");
});

test("a scroll helper that dies is started again, or the dial says that it can't scroll", {}, async (b) => {
  b.put("dial", "dial", { turn: "scroll" });
  await sleep(300);
  b.turn("dial", 1);
  await until(() => clicks(b) === 1, "the first turn");
  const helper = readFileSync(`/proc/${b.plugin.pid}/task/${b.plugin.pid}/children`, "utf8").trim().split(" ").find((pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("scroll.py"));
  process.kill(Number(helper), "SIGKILL");
  for (let i = 0; i < 20 && clicks(b) < 2 && !b.words("dial").includes("Can't scroll"); i++) {
    b.turn("dial", 1); // some to a pipe that is gone, or going
    await sleep(100);
  }
  assert.ok(clicks(b) > 1 || b.words("dial").includes("Can't scroll"), "the next turns do something");
  assert.deepEqual(b.exits, []);
});

test("a scroll helper that dies each time is not started again at every turn", python("echo ready; sleep 0.1; echo broken >&2; exit 3"), async (b) => {
  b.put("dial", "dial", { turn: "scroll" });
  await sleep(300);
  await turns(b, "dial", 8, 250);
  await b.shows("dial", "Can't scroll");
  const starts = b.read("starts").trim().split("\n").length;
  assert.ok(starts <= 3, `started ${starts} times`);
});

test("a dial's hold that showed the notifications works once it is the dial's", {}, async (b) => {
  b.phone("notify 1 Messages Ann");
  b.put("keys.1", "battery");
  b.put("dial:hold", "notifications");
  await b.title("keys.1", "80%");
  await sleep(300);
  b.phone("unnotify 1");
  await sleep(300);
  b.gone("dial:hold");
  b.put("dial:hold", "dial", { press: "ring" });
  await sleep(100);
  b.press("dial:hold");
  await b.called("ring");
});

test("a text on its way stays with its own key: another in the same place is sent as well, and says its own", { bin: { "kdeconnect-cli": cli("sleep 1") } }, async (b) => {
  const [mum, dad] = ["111", "222"].map((to) => ({ to, message: "Hi", confirm: "no" }));
  b.put("keys.0", "sms", mum);
  await sleep(500);
  b.press("keys.0");
  await b.title("keys.0", "Sending…");
  await until(() => texts(b).length === 1, "the first");
  b.gone("keys.0");
  b.put("keys.0", "battery");
  await b.title("keys.0", "80%");
  await sleep(1300);
  assert.equal(b.titles["keys.0"], "80%", "not what became of a text");
  for (const settings of [mum, dad]) for (const event of ["keyDown", "keyUp"]) b.tell({ event, action: "sms", context: "run.sms", settings });
  await until(() => texts(b).length === 3, "both of two texts run on no key");
});

test("a listener that can't be started, for want of memory, is tried again", { env: broken(`
  const c = require("node:child_process"), real = c.spawn;
  let times = 0;
  c.spawn = (...of) => { if (times++ < 2) throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" }); return real(...of); };`) }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  await until(() => {
    b.phone("battery 42 0");
    return b.titles["keys.1"] === "42%";
  }, "the plugin to hear the phone", 9000);
  assert.deepEqual(b.exits, []);
});

// ---- the computer's clock ----

const clock = join(mkdtempSync(join(tmpdir(), "kdc-clock-")), "clock.cjs");
writeFileSync(clock, `let back = 0; const now = Date.now; Date.now = () => now() - back; process.on("SIGUSR2", () => (back = 3600_000));`);
test("what is shown for a moment goes in time though the computer's clock is set back meanwhile", { env: { NODE_OPTIONS: `--require ${clock}` } }, async (b) => {
  b.put("keys.0", "ring");
  b.put("keys.1", "battery");
  b.put("dial", "dial", { press: "ring", face: "status" });
  await b.title("keys.1", "80%");
  b.press("keys.0");
  b.press("dial");
  await b.title("keys.0", "Ringing…");
  await b.shows("dial", "Ringing");
  b.plugin.kill("SIGUSR2");
  await b.title("keys.0", null, 3500);
  await b.shows("dial", "Battery", 3500);
});

await run();
