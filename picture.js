// The dial's background picture: what kind of file it is and how many pixels, read from the
// file's first bytes; and a PNG or JPEG made small enough to cut the dial's part out of it
// quickly (png.js and jpeg.js read the pixels, shrink.js makes them fewer). A WebP, and a PNG or
// JPEG of a kind those can't read, goes to HubDeck as it is; but not a JPEG in CMYK colours,
// which HubDeck draws as grey stripes. Pure functions: bytes in, facts or pixels out.

"use strict";

const png = require("./png.js");
const jpeg = require("./jpeg.js");
const { Shrinker, cut, upright } = require("./shrink.js");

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

/** What a file's bytes are: { mime, width, height, animated } or null when it is no picture the dial takes. */
function kind(bytes) {
  let found = null;
  try {
    found = pngSize(bytes) ?? jpegSize(bytes) ?? webpSize(bytes);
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
  if (!found) return { why: "is not a PNG, JPEG or WebP picture" };
  if (found.animated) return { why: "is an animated WebP; a still picture is needed" };
  const { mime, width, height } = found;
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
 * A picture file's bytes -> what the dial can show: { pixels } (a PNG or JPEG, shrunk),
 * { picture } (to go to HubDeck as it is: a WebP, or a small PNG or JPEG that can't be read
 * here) or { why }. `note`: why a PNG or JPEG was not shrunk, for the log.
 */
async function load(bytes) {
  const found = kind(bytes);
  if (!found || found.mime === "image/webp") return read(bytes);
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

module.exports = { read, load, shrunk, kind, dialCut, keptSize, tooBig, MAX_BYTES, MAX_PIXELS, MAX_FILE, MAX_READ_PIXELS, DIAL };
