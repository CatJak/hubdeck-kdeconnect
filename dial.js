// Drawing the round dial screen (240 x 240): the clock, weather and phone faces, a message, and a
// value ring while something is turned. Pure functions: data in, an SVG data URI out.

"use strict";

const SIZE = 240;
const C = SIZE / 2;
const BG = "#14121a";
const FG = "#f2f0f7";
const MUTED = "#a8a4b5";
const ACCENT = "#c4b5fd";
const TRACK = "#3a3646";

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/** Width of the round screen at height y, less a margin. */
const chord = (y, margin = 14) => Math.max(0, 2 * Math.sqrt(Math.max(0, C * C - (y - C) ** 2)) - 2 * margin);

/** Roughly how many characters of size px fit in width w. */
const fits = (w, px) => Math.max(1, Math.floor(w / (px * 0.56)));

function cut(s, n) {
  s = String(s ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, Math.max(1, n - 1)).trimEnd() + "…" : s;
}

function text(x, y, px, color, s, weight = 400) {
  return `<text x="${x}" y="${y}" font-size="${px}" font-weight="${weight}" fill="${color}" text-anchor="middle">${esc(s)}</text>`;
}

/** A line cut to the screen's width at its height. */
function line(y, px, color, s, weight = 400) {
  return text(C, y, px, color, cut(s, fits(chord(y - px / 3), px)), weight);
}

/** Text broken into at most `rows` lines from y down, each as wide as the screen allows there. */
function paragraph(y, px, color, s, rows, step = px * 1.25) {
  const words = String(s ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  let out = "";
  for (let r = 0; r < rows && words.length; r++) {
    const ly = y + r * step;
    const room = fits(chord(ly - px / 3), px);
    let row = "";
    while (words.length && (row ? row.length + 1 + words[0].length : words[0].length) <= room) row += (row ? " " : "") + words.shift();
    if (!row) row = words.shift(); // one word longer than the line: cut below
    if (r === rows - 1 && words.length) row += " " + words.splice(0).join(" ");
    out += text(C, ly, px, color, cut(row, room));
  }
  return out;
}

function svg(body) {
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}"><rect width="${SIZE}" height="${SIZE}" fill="${BG}"/>${body}</svg>`;
  return "data:image/svg+xml;base64," + Buffer.from(doc).toString("base64");
}

/** "3 new" at the top of a face when messages are waiting. */
function badge(count) {
  if (!count) return "";
  const label = `${count} new`;
  const w = 22 + label.length * 8.5;
  return `<rect x="${C - w / 2}" y="18" width="${w}" height="24" rx="12" fill="${ACCENT}"/>` + text(C, 35, 15, BG, label, 700);
}

/** A ring around the edge, filled to v (0..1). */
function ring(v, color = ACCENT, r = 104, width = 10) {
  v = Math.min(1, Math.max(0, v));
  let out = `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${TRACK}" stroke-width="${width}"/>`;
  if (v >= 0.999) return out + `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${color}" stroke-width="${width}"/>`;
  if (v > 0) {
    const a = (v * 360 - 90) * (Math.PI / 180);
    const [ex, ey] = [C + r * Math.cos(a), C + r * Math.sin(a)];
    out += `<path d="M${C} ${C - r} A${r} ${r} 0 ${v > 0.5 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round"/>`;
  }
  return out;
}

// ---------- faces ----------

function clock(now, { waiting = 0, hour12 } = {}) {
  const time = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12 });
  const date = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
  return svg(badge(waiting) + text(C, 136, time.length > 5 ? 50 : 60, FG, time, 600) + line(172, 18, MUTED, date));
}

/** Simple weather pictures, about 56 px wide, centred on (x, y). */
function sky(code, day, x, y) {
  const sun = `<circle cx="${x}" cy="${y}" r="13" fill="#fcd34d"/>` + [...Array(8)].map((_, i) => {
    const a = (i * Math.PI) / 4;
    return `<line x1="${x + 18 * Math.cos(a)}" y1="${y + 18 * Math.sin(a)}" x2="${x + 25 * Math.cos(a)}" y2="${y + 25 * Math.sin(a)}" stroke="#fcd34d" stroke-width="3" stroke-linecap="round"/>`;
  }).join("");
  const moon = `<path d="M${x + 6} ${y - 18} a18 18 0 1 0 12 26 a14 14 0 1 1 -12 -26z" fill="#e5e7eb"/>`;
  const cloud = (cx, cy, color = "#d1d5db") =>
    `<g fill="${color}"><circle cx="${cx - 12}" cy="${cy + 2}" r="10"/><circle cx="${cx + 2}" cy="${cy - 6}" r="14"/><circle cx="${cx + 15}" cy="${cy + 3}" r="9"/><rect x="${cx - 22}" y="${cy + 2}" width="46" height="11" rx="5.5"/></g>`;
  const under = (fn) => [-12, 0, 12].map(fn).join("");
  if (code === 0) return day ? sun : moon;
  if (code <= 2) return (day ? `<g transform="translate(-10 -8)">${sun}</g>` : `<g transform="translate(-10 -8)">${moon}</g>`) + cloud(x + 6, y + 6);
  if (code === 3) return cloud(x, y);
  if (code === 45 || code === 48) return [-10, 0, 10].map((d, i) => `<line x1="${x - 24 + i * 4}" y1="${y + d}" x2="${x + 24 - i * 4}" y2="${y + d}" stroke="#d1d5db" stroke-width="4" stroke-linecap="round"/>`).join("");
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return cloud(x, y - 8) + under((d) => `<circle cx="${x + d}" cy="${y + 18}" r="3" fill="#f9fafb"/>`);
  if (code >= 95) return cloud(x, y - 8, "#9ca3af") + `<path d="M${x + 2} ${y + 4} l-8 13 h7 l-4 11 l12 -16 h-7 l4 -8z" fill="#fcd34d"/>`;
  if (code >= 51) return cloud(x, y - 8, "#9ca3af") + under((d) => `<line x1="${x + d + 2}" y1="${y + 12}" x2="${x + d - 2}" y2="${y + 22}" stroke="#93c5fd" stroke-width="3" stroke-linecap="round"/>`);
  return cloud(x, y);
}

const SKY_WORDS = [
  [0, "Clear"], [1, "Mostly clear"], [2, "Partly cloudy"], [3, "Cloudy"], [48, "Fog"], [57, "Drizzle"],
  [67, "Rain"], [77, "Snow"], [82, "Showers"], [86, "Snow showers"], [99, "Thunderstorm"],
];
const skyWord = (code) => (SKY_WORDS.find(([max]) => code <= max) ?? [0, ""])[1];

function weather(w, { waiting = 0 } = {}) {
  if (!w || w.error || !w.current) {
    const why = !w ? "Loading…" : w.error ?? "No data";
    return svg(badge(waiting) + text(C, 96, 22, FG, "Weather", 600) + paragraph(126, 15, MUTED, why, 4, 20));
  }
  const { temperature, code, day, high, low, unit } = w.current;
  // the place at the top, where the round screen is wide enough; the badge takes its spot
  return svg(
    (waiting ? badge(waiting) : line(46, 13, MUTED, w.place ?? "")) +
      sky(code, day, C, 86) +
      text(C, 154, 46, FG, `${Math.round(temperature)}°`, 600) +
      line(178, 17, FG, skyWord(code)) +
      line(200, 15, MUTED, `H ${Math.round(high)}°  L ${Math.round(low)}°${unit === "F" ? "  °F" : ""}`),
  );
}

/** Signal bars 0..4. */
function bars(strength, x, y) {
  return [0, 1, 2, 3].map((i) => `<rect x="${x + i * 8}" y="${y - 5 - i * 4}" width="5" height="${5 + i * 4}" rx="1" fill="${i < strength ? FG : TRACK}"/>`).join("");
}

function status(s, { waiting = 0 } = {}) {
  if (!s?.connected) return svg(badge(waiting) + text(C, 118, 22, FG, s?.name || "Phone", 600) + text(C, 146, 17, MUTED, "Not connected"));
  const b = s.battery;
  const charge = b && b.charge >= 0 ? b.charge : null;
  const color = charge === null ? TRACK : b.charging ? "#86efac" : charge <= (s.low ?? 20) ? "#f87171" : ACCENT;
  let body = badge(waiting) + ring(charge === null ? 0 : charge / 100, color);
  body += line(waiting ? 64 : 70, 15, MUTED, s.name);
  body += text(C, 136, 48, FG, charge === null ? "?" : `${charge}%`, 600);
  body += text(C, 160, 15, MUTED, charge === null ? "Battery unknown" : b.charging ? "Charging" : "Battery");
  if (s.network) {
    const label = s.network.type || "Signal";
    const w = label.length * 8 + 36;
    body += text(C - w / 2 + label.length * 4, 188, 14, FG, label) + bars(s.network.strength ?? 0, C - w / 2 + label.length * 8 + 6, 189);
  }
  return svg(body);
}

function message(note, index, count) {
  let body = line(48, 14, ACCENT, note.appName, 600);
  body += line(78, 21, FG, note.title || note.appName, 700);
  body += paragraph(108, 17, FG, note.text, 4, 22);
  body += text(C, 214, 13, MUTED, count > 1 ? `${index + 1} of ${count}` : "");
  return svg(body);
}

/** While something is turned: a ring with the value and what it is. */
function value(v, caption) {
  const n = Math.round(Math.min(1, Math.max(0, v)) * 100);
  return svg(ring(v, ACCENT, 104, 12) + text(C, 142, 56, FG, String(n), 600) + text(C, 172, 16, MUTED, caption));
}

/** A short message in the middle, e.g. "Not dismissable". */
function notice(s) {
  return svg(paragraph(112, 19, FG, s, 3, 24));
}

module.exports = { clock, weather, status, message, value, notice, skyWord, cut, chord };
