// Reads the dial's background picture on a thread of its own, so that a big photo, which takes a
// second or so to shrink, never holds the plugin up. Started by plugin.js for one file; answers
// once with what picture.js made of it, and ends.

"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { readFile } = require("node:fs/promises");
const pictures = require("./picture.js");

readFile(workerData.file)
  .then(pictures.load)
  .then(
    (found) => parentPort.postMessage(found, found.pixels ? [found.pixels.data.buffer] : []),
    (e) => parentPort.postMessage({ failed: { code: e?.code, message: String(e?.message ?? e) } }),
  );
