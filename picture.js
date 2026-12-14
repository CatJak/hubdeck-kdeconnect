// The dial's background picture: what kind of file it is and how many pixels, read from the
// file's first bytes. Pure functions: bytes in, facts out. Nothing is decoded here; HubDeck
// draws the picture itself.

"use strict";

/**
 * The biggest file taken, and the most pixels (2560 x 1440 still goes): HubDeck decodes the
 * picture again for every frame it draws.
 */
const MAX_BYTES = 500 * 1024;
const MAX_PIXELS = 4_200_000;

const ascii = (bytes, at, n) => bytes.toString("latin1", at, at + n);

function png(b) {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.readUInt32BE(4) !== 0x0d0a1a0a || ascii(b, 12, 4) !== "IHDR") return null;
  return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpeg(b) {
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

function webp(b) {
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

/**
 * A picture file's bytes -> { picture: { mime, data (base64), width, height } }, or { why } when
 * it can't be the dial's background: `why` finishes the sentence "The picture ...".
 */
function read(bytes) {
  if (bytes.length > MAX_BYTES) return { why: tooBig(bytes.length) };
  let found = null;
  try {
    found = png(bytes) ?? jpeg(bytes) ?? webp(bytes);
  } catch {
    // cut short: not a whole picture
  }
  if (!found) return { why: "is not a PNG, JPEG or WebP picture" };
  if (found.animated) return { why: "is an animated WebP; a still picture is needed" };
  const { mime, width, height } = found;
  if (!(width >= 1 && height >= 1)) return { why: "is not a PNG, JPEG or WebP picture" };
  if (width * height > MAX_PIXELS) return { why: `has too many pixels (${width} x ${height})` };
  return { picture: { mime, data: bytes.toString("base64"), width, height } };
}

const tooBig = (size) => `is ${Math.ceil(size / 1024)} KB; the most is ${MAX_BYTES / 1024} KB`;

module.exports = { read, tooBig, MAX_BYTES, MAX_PIXELS };
