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

await run();
