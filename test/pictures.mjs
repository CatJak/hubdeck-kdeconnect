// The dial's background picture when things go wrong around it: ffmpeg missing or too slow, a
// video taken off the dial while it is read, two moving pictures at once, the computer's clock set
// back, a GIF that claims an enormous picture. Run with `npm test -- pictures`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { run, sleep, test, until } from "./bench.mjs";

const files = mkdtempSync(join(tmpdir(), "kdc-pictures-"));
const le16 = (v) => Buffer.from([v & 255, v >> 8]);

/** A GIF of 16 x 16 whose pictures are each of one colour, `delay` hundredths of a second long; `big`: the number of the one that says it is 65535 x 65535. */
function gif(name, n, delay, big = -1) {
  const parts = [Buffer.from("GIF89a"), le16(16), le16(16), Buffer.from([0xf7, 0, 0]), Buffer.from([...Array(256)].flatMap((_, i) => [i, 255 - i, 90]))];
  for (let i = 0; i < n; i++) {
    const side = le16(i === big ? 65535 : 16);
    parts.push(Buffer.from([0x21, 0xf9, 4, 4]), le16(delay), Buffer.from([0, 0, 0x2c, 0, 0, 0, 0]), side, side, Buffer.from([0, 8]));
    // 256 codes of nine bits, all the same colour, after a "forget all"; and again halfway, so that they never grow
    const bits = [256, ...Array(128).fill(i * 9), 256, ...Array(128).fill(i * 9), 257].map((c) => [...Array(9)].map((_, b) => (c >> b) & 1)).flat();
    const bytes = [];
    for (let at = 0; at < bits.length; at += 8) bytes.push(bits.slice(at, at + 8).reduce((v, b, k) => v | (b << k), 0));
    for (let at = 0; at < bytes.length; at += 255) parts.push(Buffer.from([Math.min(255, bytes.length - at), ...bytes.slice(at, at + 255)]));
    parts.push(Buffer.from([0]));
  }
  writeFileSync(join(files, name), Buffer.concat([...parts, Buffer.from([0x3b])]));
  return join(files, name);
}

const FFMPEG = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
/** A video of `n` pictures, ten a second. */
function video(name, n) {
  const made = spawnSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=10", "-frames:v", String(n), "-c:v", "mjpeg", join(files, name)], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  return join(files, name);
}

/** The background picture in an image of the dial, or null. */
const behind = (svg) => /<image href="([^"]*)"/.exec(svg ?? "")?.[1] ?? null;
/** The different background pictures a dial was sent since `since`. */
const pictures = (b, context, since) => new Set(b.sent.filter((m) => m.event === "setImage" && m.context === context && m.at >= since).map((m) => behind(Buffer.from(m.image.split(",")[1], "base64").toString())).filter(Boolean));
const plays = (b, context, ms, n = 5) => {
  const since = Date.now();
  return until(() => pictures(b, context, since).size >= n, () => `${context} to play; it shows ${pictures(b, context, since).size} pictures, and ${JSON.stringify(b.words(context))}`, ms);
};

if (!FFMPEG) console.log("SKIPPED: the tests that play a video (there is no ffmpeg here)");
else {
  const clip = video("clip.mkv", 15);
  // a computer without ffmpeg, until the test puts it there
  const tools = [1, 2].map(() => mkdtempSync(join(tmpdir(), "kdc-tools-")));
  const install = (dir) => writeFileSync(join(dir, "ffmpeg"), `#!/bin/sh\nPATH=/usr/bin:/bin exec ${FFMPEG} "$@"\n`, { mode: 0o755 });

  test("ffmpeg installed later: the video plays by itself, and its want is said once", { env: { PATH: tools[0], KDC_PICTURE_AGAIN: "500" } }, async (b) => {
    b.put("dial", "dial", { picture: clip });
    await b.shows("dial", "ffmpeg is");
    await until(() => !b.words("dial").includes("ffmpeg is"), "the notice to go", 7000);
    const after = b.sent.length;
    await sleep(2600); // looked at every two seconds: tried again in this time
    assert.ok(!b.sent.slice(after).some((m) => m.event === "setImage" && Buffer.from(m.image.split(",")[1], "base64").includes("ffmpeg")), "not said again");
    install(tools[0]);
    await plays(b, "dial", 6000);
  });

  test("ffmpeg installed later: another setting changed has the video tried again at once", { env: { PATH: tools[1] } }, async (b) => {
    b.put("dial", "dial", { picture: clip });
    await b.shows("dial", "ffmpeg is");
    install(tools[1]);
    b.put("dial", "dial", { picture: clip, color: "blue" });
    await plays(b, "dial", 6000);
  });

  test("a video too slow to read whole plays what was read of it", { env: { KDC_VIDEO_AT_MOST: "2000" }, bin: { ffmpeg: `#!/bin/sh\n${FFMPEG} "$@"\ncase "$*" in *mjpeg*) exec sleep 60;; esac\n` } }, async (b) => {
    b.put("dial", "dial", { picture: clip });
    await plays(b, "dial", 8000, 10);
    assert.ok(b.logs.some((l) => l.includes("takes too long to read: its first 1.5 s play")), "said in the log");
    assert.ok(!b.words("dial").includes("picture"), "not on the dial");
  });

  test("a video taken off the dial is not read on: ffmpeg is stopped, and the next picture comes", { bin: { ffmpeg: `#!/bin/sh\ncase "$*" in *mjpeg*) echo $$ > ${files}/pid; exec sleep 60;; esac\nexec ${FFMPEG} "$@"\n` } }, async (b) => {
    b.put("dial", "dial", { picture: clip });
    await until(() => existsSync(join(files, "pid")) && readFileSync(join(files, "pid"), "utf8").trim(), "ffmpeg to cut the squares");
    b.put("dial", "dial", { picture: gif("next.gif", 8, 10) });
    await plays(b, "dial", 6000);
    assert.ok(!existsSync(`/proc/${readFileSync(join(files, "pid"), "utf8").trim()}`), "that ffmpeg is gone");
  });
}

test("a moving picture starts at once beside one whose pictures stay long", {}, async (b) => {
  b.put("dial.1", "dial", { picture: gif("slow.gif", 2, 900) });
  await until(() => behind(b.images["dial.1"]), "the slow GIF");
  await sleep(300); // its next picture is waited for by now
  b.put("dial.2", "dial", { picture: gif("quick.gif", 10, 10) });
  await plays(b, "dial.2", 4000);
});

const clock = join(files, "clock.cjs");
writeFileSync(clock, `let back = 0; const now = Date.now; Date.now = () => now() - back; process.on("SIGUSR2", () => (back = 3600_000));`);
test("a moving picture plays on when the computer's clock is set back", { env: { NODE_OPTIONS: `--require ${clock}` } }, async (b) => {
  b.put("dial", "dial", { picture: gif("moves.gif", 10, 10) });
  await plays(b, "dial", 5000);
  b.plugin.kill("SIGUSR2");
  await sleep(500);
  await plays(b, "dial", 3000);
});

test("a GIF's picture of an enormous size is not read", {}, async () => {
  const { load } = createRequire(import.meta.url)("../picture.js");
  const first = await load(readFileSync(gif("big1.gif", 3, 10, 0)));
  assert.deepEqual([first.why, first.pixels], ["can't be read (too many pixels: 65535 x 65535)", undefined]);
  const later = await load(readFileSync(gif("big2.gif", 5, 10, 3)));
  assert.equal(later.moving?.frames.length, 3, "those before it play");
});

await run();
