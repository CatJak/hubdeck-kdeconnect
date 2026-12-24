// The phones: which one is meant, how they are looked up, KDE Connect stopping and hanging, away
// mode, the remembered files, the weather's age and the clock's time zone.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync, rmSync } from "node:fs";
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

/**
 * busctl, with a list of what it was asked in busctl.log. A file `fail` with some words in it
 * makes each call that has these words fail; one named `hold` lets it have its answer, but tells
 * it only once the file is gone.
 */
const busctl = `#!/bin/sh
echo "$$ $*" >> "$HOME/busctl.log"
PATH=\${PATH#*:}
has() { [ -s "$HOME/$1" ] || return 1; words=$(cat "$HOME/$1"); case "$*" in *"$words"*) return 0 ;; esac; return 1; }
if has fail "$@"; then echo "Call failed: made to" >&2; exit 1; fi
has hold "$@" || exec busctl "$@"
answer=$(busctl "$@"); code=$?
echo "$$ has its answer" >> "$HOME/busctl.log"
while has hold "$@"; do sleep 0.02; done
echo "$answer"; echo "$$ told it" >> "$HOME/busctl.log"
exit $code
`;
const asked = (b, words) => b.read("busctl.log").split("\n").filter((l) => l.includes(words));
const put = (b, name, text) => writeFileSync(join(b.dir, name), text);
const drop = (b, name) => rmSync(join(b.dir, name), { force: true });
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
  await sleep(2000);
  assert.equal(b.titles["keys.9"], "Away mode\non");
  assert.equal(b.read("loginctl.log"), "");
  b.phone("leave");
  await b.title("keys.9", "Away");
});

test("when what the devices are can't be read, the first one is taken, as ever", { before: async (b) => (await withLaptop(b), put(b, "fail", "device type")), bin: { busctl } }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "Battery\nunknown");
});

// ---- KDE Connect stopping, hanging, coming back ----

test("KDE Connect stays quit when it was quit", { before: async () => rmSync(STARTED, { force: true }) }, async (b) => {
  b.put("keys.1", "battery");
  await b.title("keys.1", "80%");
  await b.stopDaemon();
  await b.title("keys.1", "Phone\noffline");
  await sleep(2500);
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

await run();
