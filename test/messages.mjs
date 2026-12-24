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

// ---------- words ----------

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
