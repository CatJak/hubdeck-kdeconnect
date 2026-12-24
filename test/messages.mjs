// The phone's notifications and calls, on keys and on the dial.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test as plainTest, run, sleep, until } from "./bench.mjs";

const require = createRequire(import.meta.url);

/** A test that begins once the plugin hears the daemon, which is some time after it registers: when its `busctl monitor` runs. */
const test = (name, options, body) =>
  plainTest(name, options, async (b) => {
    b.put("hears", "battery");
    await b.title("hears", "80%");
    for (let charge = 1; b.titles.hears !== `${charge - 1}%`; charge++) {
      if (charge > 99) throw new Error("the plugin doesn't hear the daemon");
      b.phone(`battery ${charge} 0`);
      await sleep(100);
    }
    await body(b);
  });

const DIAL = { face: "status", press: "playpause", popup: "30" };
/** What the dial's status face says and a message never does. */
const FACE = "Battery";
/** Longer than the moment after a change in which a press is not taken for what has just come. */
const SEEN = 900;
/** `busctl` whose answer to a call that has `words` in it comes late while the bench's folder has a file "slow". */
const slowly = (words, seconds) => `#!/bin/sh
here="\${0%/*}/.."
case "$*" in
  *" monitor "*) ;;
  *"${words}"*)
    if [ -e "$here/slow" ]; then
      said="$(/usr/bin/busctl "$@")"; code=$?
      echo "$*" >> "$here/late"; sleep ${seconds}
      printf '%s\\n' "$said"; exit $code
    fi ;;
esac
exec /usr/bin/busctl "$@"
`;
const slow = (b) => writeFileSync(join(b.dir, "slow"), "");
const reads = (b, id) => b.calls(`read ${id}`).filter((c) => c === `read ${id}`).length;
/** How far down the list the dial is: "2/3". */
const at = (b, context = "dial") => b.images[context]?.match(/data-at="([^"]+)"/)?.[1] ?? "";
/** The dial goes on showing this for `ms`. */
async function stays(b, context, want, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) assert.ok(b.words(context).includes(want), `${context} shows ${JSON.stringify(b.words(context))}, not ${JSON.stringify(want)}`);
}

// ---------- a notification that changes ----------

test("a changed notification takes the dial, though releases only say it on the notification itself", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.put("key", "notifications");
  b.phone("notify 1 Messages Mum|Dinner on Sunday?");
  await b.shows("dial", "Dinner on Sunday?");
  b.phone("notify 2 Files Report.pdf|Received");
  await b.shows("dial", "Received");
  b.phone("update 1 Messages Mum|Or on Saturday?");
  await b.shows("dial", "Or on Saturday?");
  assert.equal(at(b), "2/2", "the changed one counts as the newest");
  assert.match(b.words("dial"), /Messages · now/);
  await b.title("key", "2\nMessages: Mum");
  // the master says a change twice: read once, shown once
  b.turn("dial", 1);
  await b.shows("dial", "Received");
  const before = reads(b, "1");
  b.phone("updated 1 Messages Mum|At eight then");
  await b.shows("dial", "At eight then");
  await sleep(400);
  assert.equal(reads(b, "1"), before + 1, "read once");
});

test("a change takes the dial only when its words are new, the phone lets it go and it isn't silent", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.put("key", "notifications");
  b.phone("notify 1 Messages Mum|Hello");
  b.phone("sticky 2 Files Copying|1 of 40");
  b.phone("notify 3 Messages Bob|Hi");
  await b.shows("dial", "Hi");
  // the same words again
  let before = reads(b, "1");
  b.phone("updated 1 Messages Mum|Hello");
  await until(() => reads(b, "1") > before, "it to be read again");
  await stays(b, "dial", "Hi", 400);
  assert.equal(at(b), "3/3", "and it keeps its place in the list");
  // a copy's progress
  b.phone("update 2 Files Copying now|2 of 40");
  await until(() => reads(b, "2") >= 2, "it to be read");
  await stays(b, "dial", "Hi", 300);
  assert.equal(b.titles.key, "3\nMessages: Bob", "the key shows the newest that its press dismisses");
  // silent when it came, silent when it changes
  b.phone("hushed 4 Backup Photos|1 of 9");
  await b.title("key", "4\nBackup: Photos");
  await stays(b, "dial", "Hi", 300);
  b.phone("update 4 Backup Photos saved|9 of 9");
  await b.title("key", "4\nBackup: Photos saved");
  await stays(b, "dial", "Hi", 300);
  b.turn("dial", 1);
  b.turn("dial", 1);
  await b.shows("dial", "Backup");
  assert.doesNotMatch(b.words("dial"), /now/, "a silent one has no age");
});

// ---------- the phone coming back ----------

test("after a reconnect the old messages come back quietly, with no age", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.put("key", "notifications");
  b.phone("notify 6 Messages Mum|Dinner?");
  b.phone("notify 7 WhatsApp Ola|See you");
  await b.shows("dial", "See you");
  b.phone("leave");
  await b.title("key", "Phone\noffline");
  await b.shows("dial", "Not connected");
  b.phone("return");
  await b.title("key", "2\nWhatsApp: Ola");
  await b.shows("dial", "2 new");
  await stays(b, "dial", FACE, 600);
  b.press("dial");
  await b.shows("dial", "WhatsApp");
  assert.doesNotMatch(b.words("dial"), /now/);
  // and what comes after that is new
  b.phone("notify 3 Messages Mum|Are you there?");
  await b.shows("dial", "Messages · now");
});

test("an old message can't pass for a new one with its number, after a reconnect or the daemon's restart", {}, async (b) => {
  b.put("key", "notifications");
  b.phone("notify 1 Messages Old");
  await b.title("key", "1\nMessages: Old");
  b.phone("leave");
  await b.title("key", "Phone\noffline");
  b.phone("quiet 1 Messages New"); // there, but its signal was missed
  b.phone("reachable 1");
  await b.title("key", "1\nMessages: New");
  await b.stopDaemon();
  await b.startDaemon();
  b.phone("quiet 1 Messages Newer");
  b.phone("storm 1");
  await b.title("key", "1\nMessages: Newer");
});

// ---------- what a press dismisses ----------

test("the dial stays on its message when others come and go, and a press dismisses that one", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  for (const [id, who] of [[1, "Ann"], [2, "Bob"], [3, "Cid"], [4, "Dee"]]) b.phone(`notify ${id} Messages ${who}|from ${who}`);
  await b.shows("dial", "from Dee");
  b.turn("dial", -1);
  await b.shows("dial", "from Cid");
  b.phone("unnotify 1");
  await until(() => at(b) === "2/3", "the list to get shorter");
  assert.match(b.words("dial"), /from Cid/);
  // one that isn't news moves to the end: the dial's place in the list moves, not the dial
  b.phone("sticky 5 Files Copying|1 of 4");
  await b.shows("dial", "1 of 4");
  b.turn("dial", -1);
  b.turn("dial", -1);
  await b.shows("dial", "from Cid");
  b.phone("unnotify 2");
  await until(() => at(b) === "1/3", "the list to get shorter again");
  b.press("dial");
  await b.called("dismiss");
  await b.shows("dial", "from Dee");
  assert.deepEqual(b.calls("dismiss"), ["dismiss 3"]);
  // the next press is for the one the first brought: the user's own doing needs no wait
  b.press("dial");
  await b.called("dismiss 4");
  // two presses at once are both for the one that shows
  for (const [id, who] of [[6, "Eve"], [7, "Fay"]]) b.phone(`notify ${id} Messages ${who}|from ${who}`);
  await b.shows("dial", "from Fay");
  await sleep(SEEN);
  b.press("dial");
  b.press("dial");
  await b.called("dismiss 7");
  await stays(b, "dial", "from", 1000);
  assert.match(b.words("dial"), /from Eve/);
  assert.deepEqual(b.calls("dismiss 6"), []);
});

test("the message shown is cleared on the phone as the dial is pressed: the one in its place stays", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  for (const [id, who] of [[1, "Ann"], [2, "Bob"], [3, "Cid"]]) b.phone(`notify ${id} Messages ${who}|from ${who}`);
  await b.shows("dial", "from Cid");
  b.phone("unnotify 3");
  await b.shows("dial", "from Bob"); // its neighbour
  b.press("dial");
  await stays(b, "dial", "from Bob", SEEN);
  assert.deepEqual(b.calls("dismiss"), [], "nothing the user has not seen");
  b.press("dial");
  await b.called("dismiss 2");
  // the last one goes: the press was not for the face's own job either
  await b.shows("dial", "from Ann");
  b.phone("unnotify 1");
  await b.shows("dial", FACE);
  b.press("dial");
  await sleep(SEEN);
  assert.deepEqual(b.calls("PlayPause"), []);
  b.press("dial");
  await b.called("PlayPause");
});

test("a message takes the dial just as it is pressed: it stays until the next press", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.phone("notify 1 Messages Ann|from Ann");
  await b.shows("dial", "from Ann");
  await sleep(SEEN);
  b.phone("notify 2 Messages Bob|from Bob");
  await b.shows("dial", "from Bob");
  b.press("dial");
  await stays(b, "dial", "from Bob", SEEN);
  assert.deepEqual(b.calls("dismiss"), []);
  // its words change under the finger
  b.phone("update 2 Messages Bob|wait, one more thing");
  await b.shows("dial", "one more thing");
  b.press("dial");
  await stays(b, "dial", "one more thing", SEEN);
  assert.deepEqual(b.calls("dismiss"), []);
  b.press("dial");
  await b.called("dismiss 2");
});

test("a message covered by a missed call is not dismissed unseen", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.phone("notify 1 Messages Ann|from Ann");
  await b.shows("dial", "from Ann");
  await sleep(SEEN);
  b.phone("missed Bob");
  await b.shows("dial", "Missed call");
  await sleep(SEEN);
  b.press("dial"); // away with the notice
  await b.shows("dial", "from Ann");
  assert.deepEqual(b.calls("dismiss"), []);
  await sleep(SEEN);
  b.press("dial");
  await b.called("dismiss 1");
});

test("a key pressed just as another message comes doesn't dismiss that one", {}, async (b) => {
  b.put("key", "notifications");
  b.phone("notify 1 Messages Ann");
  await b.title("key", "1\nMessages: Ann");
  await sleep(SEEN);
  b.phone("notify 2 Messages Bob");
  await b.title("key", "2\nMessages: Bob");
  b.press("key");
  await sleep(SEEN);
  assert.deepEqual(b.calls("dismiss"), []);
  b.press("key");
  await b.called("dismiss 2");
  await b.title("key", "1\nMessages: Ann");
  b.press("key"); // brought by the press before: no wait
  await b.called("dismiss 1");
});

test("two presses while KDE Connect is slow dismiss one message, not the next one unseen", {}, async (b) => {
  b.put("key", "notifications");
  for (const n of [1, 2, 3, 4, 5, 6]) b.phone(`notify ${n} Messages Mum${n}`);
  await b.title("key", "6\nMessages: Mum6");
  for (const [newest, slow] of [[6, 50], [5, 100], [4, 200]]) {
    await sleep(SEEN);
    b.mock.kill("SIGSTOP");
    b.press("key");
    await sleep(250);
    b.press("key");
    await sleep(slow);
    b.mock.kill("SIGCONT");
    await b.called(`dismiss ${newest}`);
    await sleep(500);
    assert.ok(!b.calls("dismiss").includes(`dismiss ${newest - 1}`), `round ${newest}: ${b.calls("dismiss")}`);
  }
  assert.ok(!b.sent.some((m) => /Didn't/.test(m.title)), "and the key says nothing of the second press");
});

test("a chat that changed silently just before the press is not dismissed unread", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  b.phone("hushedchat 1 Messages Bob|<b>Bob</b>: hello");
  await sleep(300);
  b.press("dial"); // silent ones wait for that
  await b.shows("dial", "hello");
  await sleep(SEEN);
  b.phone("update 1 Messages Bob|<b>Bob</b>: read this");
  await b.shows("dial", "read this");
  b.press("dial");
  await sleep(SEEN);
  assert.deepEqual(b.calls("dismiss"), []);
  b.press("dial");
  await b.called("dismiss 1");
});

test("run on no key, the notifications action dismisses the newest", {}, async (b) => {
  b.phone("notify 1 Messages Ann");
  b.phone("notify 2 Messages Bob");
  await sleep(SEEN);
  for (const event of ["keyDown", "keyUp"]) b.tell({ event, action: "notifications", context: "run.notifications", settings: {} });
  await b.called("dismiss 2");
});

const before26 = "#!/bin/sh\n/usr/bin/busctl \"$@\" | sed -u s/isConversation/unknownThen/\n";
test("a KDE Connect before 26.04, which knows no chats, has its notifications shown", { bin: { busctl: before26 } }, async (b) => {
  b.put("key", "notifications");
  b.put("dial", "dial", DIAL);
  b.phone("notify 1 Messages Mum|Is <b> a tag?");
  await b.title("key", "1\nMessages: Mum");
  await b.shows("dial", "Is <b> a tag?");
});

// ---------- the list ----------

const waiting = (b) => ["quiet 10 App Ten", "quiet 9 App Nine", "quiet 11 App Eleven", "quiet 2 App Two"].forEach((line) => b.phone(line));
test("at the start the newest is the one posted last, in whatever order the phone's list comes", { before: waiting }, async (b) => {
  b.put("key", "notifications");
  b.put("dial", "dial", { ...DIAL, turn: "messages" });
  await b.title("key", "4\nApp: Eleven");
  b.turn("dial", 1);
  await b.shows("dial", "Eleven");
  for (const next of ["Ten", "Nine", "Two"]) {
    b.turn("dial", -1);
    await b.shows("dial", next);
  }
});

test("a message that comes while the list is fetched is kept", { bin: { busctl: slowly("activeNotifications", 0.8) } }, async (b) => {
  b.put("key", "notifications");
  b.phone("notify 1 Messages Ann");
  await b.title("key", "1\nMessages: Ann");
  slow(b);
  b.phone("storm 1"); // something changed: the plugin asks for the list
  await until(() => b.read("late").includes("activeNotifications"), "the list to be on its way");
  b.phone("notify 2 Messages Bob");
  await b.title("key", "2\nMessages: Bob");
  const end = Date.now() + 1200;
  while (Date.now() < end) {
    assert.equal(b.titles.key, "2\nMessages: Bob");
    await sleep(20);
  }
});

test("a message cleared while it is read doesn't come back", { bin: { busctl: slowly("notifications/1", 0.6) } }, async (b) => {
  b.put("key", "notifications");
  b.put("dial", "dial", DIAL);
  b.phone("notify 1 Messages Ann|one");
  b.phone("notify 2 Messages Bob|two");
  await b.title("key", "2\nMessages: Bob");
  slow(b);
  b.phone("update 1 Messages Ann|new words");
  await until(() => b.read("late").includes("notifications/1"), "it to be read");
  b.phone("unnotify 1");
  await b.title("key", "1\nMessages: Bob");
  await sleep(1000);
  assert.equal(b.titles.key, "1\nMessages: Bob");
  assert.match(b.words("dial"), /two/);
  // cleared before it was read at all
  b.phone("notify 3 Messages Cid|three");
  b.phone("unnotify 3");
  await sleep(400);
  assert.equal(b.titles.key, "1\nMessages: Bob");
  assert.deepEqual(b.logs.filter((l) => /notification \d/.test(l)), [], "and nothing to complain of");
});

// ---------- words ----------

test("a chat's HTML is turned into words, others' text is left as it is", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  // as 26.04 writes it: the first sender is the title
  b.phone("chat 1 WhatsApp Ann|Tom &amp; I are here<br/>&lt;3 &amp;amp; &#8364;5&#x21;<br/><b>Me &amp; Co</b><br/>On my way<br/><b>Ann</b><br/>Good");
  await b.shows("dial", "Good");
  assert.match(b.words("dial"), /Ann \/ Tom & I are here \/ <3 &amp; €5! \/ Me & Co: On my way \/ Ann: Good/);
  // and as 26.12 does
  b.phone("chat 2 Signal Family|<b>Ann</b>\\nHi<br/>all<br/><b>Bob</b>\\nHello");
  await b.shows("dial", "Bob: Hello");
  assert.match(b.words("dial"), /Family \/ Ann: Hi \/ all \/ Bob: Hello/);
  // not a chat: the sender's own characters
  b.phone("notify 3 Mail Lesson 3|<b>bold</b> is &lt;b&gt; &amp;amp;<br/>");
  await b.shows("dial", "<b>bold</b> is &lt;b&gt;");
});

test("of a long chat the newest message is on the screen, and its beginning when it is long itself", {}, async (b) => {
  b.put("dial", "dial", DIAL);
  const old = [...Array(24)].map((_, i) => `message number ${i} of a long talk about nothing much`);
  b.phone(`chat 1 WhatsApp Ann|${[...old, "<b>Bob</b>\\nThe train leaves at 9:40"].join("<br/>")}`);
  await b.shows("dial", "Bob: The train leaves");
  assert.match(b.words("dial").replaceAll(" / ", " "), /message number 23 of a long talk about nothing much Bob: The train leaves at 9:40/);
  assert.doesNotMatch(b.words("dial"), /number 2 /);
  b.phone(`chat 2 WhatsApp Cid|${[...old, `Now listen: ${"this goes on and on ".repeat(100)}`].join("<br/>")}`);
  await b.shows("dial", "Now listen: this goes on");
  assert.match(b.words("dial"), /…$/);
});

test("a message of any length costs the same to draw, and reads as it did", {}, async (b) => {
  const metrics = require("../metrics.js");
  const draw = require("../dial.js");
  const real = metrics.width;
  let measured = 0;
  metrics.width = (s, ...more) => ((measured += String(s).length), real(s, ...more));
  /** Letters measured to draw a message with these words, title and app. */
  const cost = (words) => {
    measured = 0;
    draw.message({ appName: words, title: words, text: words, at: 1 }, 0, 3, { left: 0.5, now: 2 });
    draw.call(words);
    draw.notice(words);
    return measured;
  };
  const word = "Lorem ipsum dolor sit amet, consectetur ";
  const some = cost(word.repeat(2_500 / 40));
  assert.ok(some < 60_000, `2,500 letters: ${some} measured`);
  const huge = cost(word.repeat(1_000_000 / 40));
  assert.ok(huge < some * 1.2, `2,500 letters: ${some} measured, a million: ${huge}`);
  assert.ok(cost("x".repeat(100_000)) < 60_000, "one word that long too");
  metrics.width = real;
  // through the plugin, on a key too
  b.put("dial", "dial", DIAL);
  b.put("key", "notifications");
  b.put("calls", "calls");
  b.phone(`notify 1 Mail ${"Subject ".repeat(300)}|${word.repeat(100)}`);
  await b.shows("dial", "Lorem ipsum dolor");
  assert.match(b.words("dial"), /Subject.*… \/ Lorem.*…$/);
  await b.title("key", "1\nMail: Subject Subject…");
  b.phone(`ring ${"Long-name-".repeat(300)}`);
  await b.title("calls", "Calling\nLong-name-Long-name-L…");
  await b.shows("dial", "Long-name");
});

// ---------- calls ----------

const CALLS = async (b) => {
  b.put("call", "calls");
  b.put("dial", "dial", DIAL);
};
const ringing = (b, who = "Mum") => b.title("call", `Calling\n${who}`);
/** It goes on ringing for `ms`. */
async function rings(b, context, title, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) assert.equal(b.titles[context], title);
}

test("a call goes on ringing when another popup is closed, and stops when its own is", {}, async (b) => {
  await CALLS(b);
  b.phone("notify 1 Messages Ann");
  b.phone("ring Mum");
  await ringing(b);
  await b.shows("dial", "Incoming call");
  b.phone("closepopup 7");
  b.phone("unnotify 1");
  await rings(b, "call", "Calling\nMum", 600);
  b.phone("answered");
  await b.title("call", null);
  await until(() => !b.words("dial").includes("Incoming call"), "the dial to leave the call");
  // a missed call's popup stays on the desktop: the daemon uses it again for the next call, under the missed call's event
  b.phone("missed Bob");
  await b.title("call", "Missed\nBob");
  b.press("call");
  b.phone("ring Eve");
  await ringing(b, "Eve");
  b.phone("answered");
  await b.title("call", null);
});

test("the same when the popups go through the portal, as from a Flatpak", {}, async (b) => {
  await CALLS(b);
  b.phone("portal 1");
  b.phone("ring Mum");
  await ringing(b);
  b.phone("closepopup 7");
  await rings(b, "call", "Calling\nMum", 400);
  b.phone("answered");
  await b.title("call", null);
});

test("two phones ring: each stops for itself, answered, talking or ended", {}, async (b) => {
  b.phone("laptop 1");
  b.put("one", "calls", { phone: "Pixel" });
  b.put("two", "calls", { phone: "Thinkpad" });
  for (const [other, end] of [["answered -", "answered"], ["talking Bob", "talking Mum"], ["ended Bob", "ended Mum"]]) {
    b.phone("ring Mum");
    b.phone("laptopcall ring Bob");
    await b.title("one", "Calling\nMum");
    await b.title("two", "Calling\nBob");
    b.phone(`laptopcall ${other}`);
    await b.title("two", null);
    await rings(b, "one", "Calling\nMum", 300);
    b.phone("laptopcall ring Bob");
    await b.title("two", "Calling\nBob");
    b.phone(end);
    await b.title("one", null);
    await rings(b, "two", "Calling\nBob", 300);
    b.phone("laptopcall answered -");
    await b.title("two", null);
  }
});

test("a call without a number says so in KDE Connect's words", {}, async (b) => {
  await CALLS(b);
  b.phone("caller unknown number");
  await ringing(b, "unknown number");
  await b.shows("dial", "unknown number");
  b.phone("caller");
  await ringing(b, "Unknown");
  await b.shows("dial", "Unknown");
});

test("the daemon stopping, or the phone leaving, ends the ringing", {}, async (b) => {
  await CALLS(b);
  b.put("pixel", "calls", { phone: "Pixel" });
  b.phone("ring Mum");
  await ringing(b);
  b.phone("leave");
  await b.title("call", null);
  b.phone("return");
  await b.shows("dial", FACE);
  await rings(b, "call", null, 300);
  b.phone("ring Bob");
  await ringing(b, "Bob");
  await b.stopDaemon();
  await b.title("call", null);
  await b.startDaemon();
  await b.shows("dial", FACE);
  await rings(b, "call", null, 300);
});

// the plugin's minute lasts a second here
const HURRY = `const wait = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...more) => wait(f, ms > 50000 ? 1000 : ms, ...more);`;
test("a call that nothing ends stops after a minute, and doesn't take the next one with it", { env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(HURRY)}` } }, async (b) => {
  await CALLS(b);
  b.phone("ring Mum");
  await ringing(b);
  await b.title("call", null);
  b.phone("ring Mum");
  await ringing(b);
  await sleep(500);
  b.phone("ring Bob"); // the first one's minute ends while this one rings
  await ringing(b, "Bob");
  await rings(b, "call", "Calling\nBob", 700);
  await b.title("call", null);
});

await run();
