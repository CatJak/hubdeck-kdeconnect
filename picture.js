// The dial's background picture: what kind of file it is and how many pixels, read from the
// file's first bytes; and a PNG or JPEG made small enough to cut the dial's part out of it
// quickly (png.js and jpeg.js read the pixels, shrink.js makes them fewer). A WebP, and a PNG or
// JPEG of a kind those can't read, goes to HubDeck as it is; but not a JPEG in CMYK colours,
// which HubDeck draws as grey stripes. A GIF that moves (gif.js reads it) becomes the dial's
// squares, one for each fifth of a second it plays. Pure functions: bytes in, facts or pixels out.

"use strict";

const png = require("./png.js");
const jpeg = require("./jpeg.js");
const gif = require("./gif.js");
const { Shrinker, cut, upright } = require("./shrink.js");
const { frame } = require("./dial.js");

/**
 * A picture that goes to HubDeck as it is: the biggest file taken, and the most pixels
 * (2560 x 1440 still goes). HubDeck decodes it again for every frame it draws.
 */
const MAX_BYTES = 500 * 1024;
const MAX_PIXELS = 4_200_000;
/** A PNG or JPEG the plugin shrinks itself: the biggest file read, and the most pixels. */
const MAX_FILE = 25 * 1024 * 1024;
const MAX_READ_PIXELS = 40_000_000;
/** The dial's screen, in pixels each way. */
const DIAL = 240;
/**
 * How small a picture is kept: its shorter side four dials long, which is all the dial shows
 * of it when zoomed in all the way; and no more pixels than this, however long it is.
 */
const KEPT_SIDE = DIAL * 4;
const KEPT_PIXELS = 2_800_000;
/** A GIF's whole screen is in memory while it is read: no more pixels than this. */
const MAX_GIF_PIXELS = 8_000_000;
/** A GIF that moves: how long each of the dial's pictures of it stays (ms), and how much of it is played. */
const STEP = 200;
const PLAYED = 20_000;

const ascii = (bytes, at, n) => bytes.toString("latin1", at, at + n);

function pngSize(b) {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.readUInt32BE(4) !== 0x0d0a1a0a || ascii(b, 12, 4) !== "IHDR") return null;
  return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpegSize(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at++; // a fill byte
      continue;
    }
    // markers that stand alone: no length follows
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // the picture's data began with no size before it
    const length = b.readUInt16BE(at + 2);
    if (length < 2) return null;
    // a start of frame: every C0..CF but the tables (C4, CC) and the reserved one (C8)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > b.length) return null;
      return { mime: "image/jpeg", width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    }
    at += 2 + length;
  }
  return null;
}

function webpSize(b) {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const kind = ascii(b, 12, 4);
  if (kind === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { mime: "image/webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") {
    return { mime: "image/webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1, animated: (b[20] & 0x02) !== 0 };
  }
  return null;
}

function gifSize(b) {
  if (b.length < 13 || !/^GIF8[79]a$/.test(ascii(b, 0, 6))) return null;
  return { mime: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

/** What a file's bytes are: { mime, width, height, animated } or null when it is no picture the dial takes. */
function kind(bytes) {
  let found = null;
  try {
    found = pngSize(bytes) ?? jpegSize(bytes) ?? gifSize(bytes) ?? webpSize(bytes);
  } catch {
    // cut short: not a whole picture
  }
  return found && found.width >= 1 && found.height >= 1 ? found : null;
}

/**
 * A picture file's bytes -> { picture: { mime, data (base64), width, height } }, to go to HubDeck
 * as it is, or { why } when it can't: `why` finishes the sentence "The picture ...".
 */
function read(bytes) {
  const found = kind(bytes);
  if (!found) return { why: "is not a PNG, JPEG, GIF or WebP picture" };
  if (found.animated) return { why: "is an animated WebP; save it as a GIF" };
  const { mime, width, height } = found;
  if (mime === "image/gif") return { why: "is a GIF, which can't be read just now" }; // it is never sent as it is
  if (bytes.length > MAX_BYTES) return { why: tooBig(bytes.length, MAX_BYTES, mime === "image/webp" ? " for a WebP" : "") };
  if (width * height > MAX_PIXELS) return { why: tooMany(width, height) };
  return { picture: { mime, data: bytes.toString("base64"), width, height } };
}

const tooBig = (size, most = MAX_FILE, of = "") => (most < 1024 * 1024 ? `is ${Math.ceil(size / 1024)} KB; the most${of} is ${most / 1024} KB` : `is ${(size / 1024 / 1024).toFixed(1)} MB; the most${of} is ${most / 1024 / 1024} MB`);
const tooMany = (width, height) => `has too many pixels (${width} x ${height})`;

/** The size a picture of `width` x `height` is kept at: see KEPT_SIDE and KEPT_PIXELS. */
function keptSize(width, height) {
  let by = Math.min(1, KEPT_SIDE / Math.min(width, height));
  if (width * by * height * by > KEPT_PIXELS) by = Math.sqrt(KEPT_PIXELS / (width * height));
  return { width: Math.max(1, Math.round(width * by)), height: Math.max(1, Math.round(height * by)) };
}

/**
 * A PNG's or JPEG's bytes -> its pixels ({ width, height, channels, data }), no bigger than the
 * dial can use, and upright when the camera noted the picture was taken turned. Throws when the
 * file is of a kind png.js or jpeg.js can't read, or is broken.
 */
async function shrunk(bytes, mime) {
  let [shrinker, turn] = [null, 1];
  const open = ({ width, height, channels, orientation }) => {
    const to = keptSize(width, height);
    shrinker = new Shrinker(width, height, channels, to.width, to.height);
    turn = orientation;
    return (row, at) => shrinker.push(row, at);
  };
  if (mime === "image/png") await png.decode(bytes, open);
  else jpeg.decode(bytes, open, keptSize);
  return upright(shrinker.picture, turn);
}

/**
 * The square of a picture of `width` x `height` that the dial shows when the picture is zoomed
 * and moved so (`framing`: { zoom, x, y }): { x, y, size }, in the picture's pixels.
 */
function seen(width, height, framing) {
  // where the whole picture would sit on the dial says which part of it is seen
  const sits = frame({ width, height, ...framing });
  const by = sits.width / width;
  return { x: -sits.x / by, y: -sits.y / by, size: DIAL / by };
}

/** A picture with nothing see-through in it, as RGB: smaller to keep and to send. */
function solid(picture) {
  const { width, height, channels, data } = picture;
  if (channels !== 4) return picture;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return picture;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, o = 0; i < data.length; i += 4, o += 3) {
    rgb[o] = data[i];
    rgb[o + 1] = data[i + 1];
    rgb[o + 2] = data[i + 2];
  }
  return { width, height, channels: 3, data: rgb };
}

/**
 * Which of a GIF's pictures the dial shows, one every STEP: `delays` is how long each shows in
 * the file (ms). Returns the file's picture for each of the dial's steps through one round, and
 * `cut`: the file plays longer than PLAYED, and only that much of it is taken. A round takes
 * the whole number of steps nearest to its length, so a short one plays a little fast or slow.
 */
function paced(delays) {
  const starts = [];
  let length = 0;
  for (const d of delays) {
    if (length >= PLAYED) break;
    starts.push(length);
    length += d;
  }
  const cut = length > PLAYED || starts.length < delays.length;
  length = Math.min(length, PLAYED);
  // two pictures that change faster than the dial does still take turns
  const n = Math.max(Math.round(length / STEP), Math.min(starts.length, 2), 1);
  const steps = [];
  for (let k = 0, i = 0; k < n; k++) {
    const at = (k * length) / n;
    while (i + 1 < starts.length && starts[i + 1] <= at) i++;
    steps.push(i);
  }
  return { steps, cut };
}

/**
 * A GIF's bytes -> { pixels } (its first picture, shrunk as a still one is) and, when it moves,
 * { moving: { frames, steps, every } }: the dial's squares of it as PNG files (base64), cut for
 * `framing`, which of them shows at each step of a round, and how long a step is (ms).
 */
function moving(bytes, framing) {
  const { steps, cut: cutShort } = paced(gif.delays(bytes));
  const wanted = new Set(steps);
  const last = steps.at(-1) ?? 0;
  const [frames, of] = [[], new Map()]; // of: the file's picture -> which of `frames` it became
  let pixels = null;
  gif.play(bytes, (screen, index) => {
    const { width, height } = screen;
    if (index === 0) {
      const to = keptSize(width, height);
      pixels = solid(cut(screen, { x: 0, y: 0, width, height }, to.width, to.height));
    }
    if (steps.length > 1 && wanted.has(index)) {
      const part = seen(width, height, framing);
      of.set(index, frames.length);
      frames.push(png.encode(solid(cut(screen, { x: part.x, y: part.y, width: part.size, height: part.size }, DIAL, DIAL))).toString("base64"));
    }
    return steps.length > 1 && index < last;
  });
  if (frames.length < 2) return { pixels };
  // pictures the file ends before: the last one that is whole stays
  return { pixels, moving: { frames, steps: steps.map((i) => of.get(i) ?? frames.length - 1), every: STEP, cut: cutShort } };
}

/**
 * A picture file's bytes -> what the dial can show: { pixels } (a PNG, JPEG or GIF, shrunk; with
 * { moving } for a GIF that moves, cut for `framing`: how the picture is zoomed and moved),
 * { picture } (to go to HubDeck as it is: a WebP, or a small PNG or JPEG that can't be read
 * here) or { why }. `note`: why a PNG or JPEG was not shrunk, for the log.
 */
async function load(bytes, framing = { zoom: 1, x: 0, y: 0 }) {
  const found = kind(bytes);
  if (!found || found.mime === "image/webp") return read(bytes);
  if (found.mime === "image/gif") {
    if (found.width * found.height > MAX_GIF_PIXELS) return { why: tooMany(found.width, found.height) };
    try {
      return moving(bytes, framing);
    } catch (e) {
      const note = String(e?.message ?? e).slice(0, 80);
      return { why: `can't be read (${note})`, note };
    }
  }
  if (found.width * found.height > MAX_READ_PIXELS) return { why: tooMany(found.width, found.height) };
  try {
    return { pixels: await shrunk(bytes, found.mime) };
  } catch (e) {
    const note = String(e?.message ?? e).slice(0, 80);
    // HubDeck's renderer can't draw these either: better said than shown wrong
    if (note === jpeg.CMYK) return { why: "is in CMYK colours; save it as RGB", note };
    const asItIs = read(bytes);
    return asItIs.picture ? { ...asItIs, note } : { why: `can't be read (${note})`, note };
  }
}

/**
 * The square of a shrunk picture the dial shows, as a PNG file. `part`: { x, y, size } in the
 * picture's pixels.
 */
function dialCut(pixels, part) {
  return png.encode(cut(pixels, { x: part.x, y: part.y, width: part.size, height: part.size }, DIAL, DIAL));
}

module.exports = { read, load, shrunk, kind, dialCut, seen, paced, keptSize, tooBig, MAX_BYTES, MAX_PIXELS, MAX_FILE, MAX_READ_PIXELS, MAX_GIF_PIXELS, DIAL, STEP, PLAYED };
