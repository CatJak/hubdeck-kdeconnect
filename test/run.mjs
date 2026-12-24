// Runs the test files, up to three at a time, each on a private session bus of its own:
// `npm test` for all of them, `npm test -- messages phones` for some.

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const asked = process.argv.slice(2);
const files = readdirSync(here).filter((f) => f.endsWith(".mjs") && !["run.mjs", "bench.mjs"].includes(f) && (!asked.length || asked.includes(f.slice(0, -4))));
files.sort((a, b) => (b === "e2e.mjs") - (a === "e2e.mjs")); // the longest first
if (!files.length) {
  console.log(`no such test file: ${asked.join(", ")}`);
  process.exit(1);
}
const failed = [];
const waiting = [...files];
async function worker() {
  for (let file; (file = waiting.shift()); ) {
    const began = Date.now();
    const [code, said] = await new Promise((resolve) => {
      const child = spawn("dbus-run-session", ["--", process.execPath, join(here, file)], { stdio: ["ignore", "pipe", "pipe"] });
      let said = "";
      for (const out of [child.stdout, child.stderr]) out.on("data", (d) => (said += d));
      child.on("error", (e) => resolve([1, `cannot run dbus-run-session: ${e.message}`]));
      child.on("close", (code) => resolve([code ?? 1, said]));
    });
    console.log(`\n==== ${file} (${Math.round((Date.now() - began) / 1000)} s)\n${said.trim()}`);
    if (code) failed.push(file);
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : `\n${files.length} test files passed`);
process.exit(failed.length ? 1 : 0);
