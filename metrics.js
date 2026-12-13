// Letter widths of IBM Plex Sans SemiBold, the font HubDeck draws a plugin's pictures in, in
// thousandths of the font size. Taken from the font's own table (the font is under the SIL Open
// Font License); used to fit text to the round screen. Letters not listed count as average, and
// wide ones (Chinese, Japanese, Korean, emoji) as a full square.

"use strict";

/** U+0020 to U+007E. */
const ASCII = [236, 309, 471, 656, 600, 960, 713, 260, 337, 337, 556, 600, 298, 402, 298, 437, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 318, 318, 600, 600, 600, 493, 899, 672, 663, 642, 689, 600, 577, 712, 719, 423, 545, 678, 521, 816, 719, 712, 641, 712, 664, 611, 580, 690, 638, 949, 655, 632, 599, 329, 437, 329, 600, 559, 600, 559, 600, 513, 600, 558, 350, 545, 588, 276, 276, 562, 294, 888, 588, 563, 600, 600, 393, 499, 374, 588, 524, 819, 544, 524, 502, 363, 376, 363, 600];

/** Other letters, by width. */
const OTHER = new Map();
for (const [width, letters] of [[0, "­"], [236, " "], [276, "ìíîïĩīĭįıĵ"], [292, "‘’"], [294, "ĺļľ"], [302, "ſ"], [303, "ł"], [309, "¡"], [345, "³"], [347, "²"], [348, "¹"], [350, "·"], [374, "ţ"], [376, "¦"], [377, "ť"], [381, "ŧ"], [393, "ŕŗř"], [420, "•"], [421, "ŀ"], [423, "ÌÍÎÏĨĪĬĮİ"], [424, "º"], [434, "ª"], [468, "®"], [470, "°"], [486, "¿"], [499, "śŝşš"], [502, "źżž"], [513, "çćĉċč"], [517, "“”"], [521, "ĹĻĽĿ"], [524, "ýÿŷ"], [531, "Ł"], [541, "¢"], [545, "«»Ĵ"], [546, "ĳ"], [553, "ĝğġģ"], [558, "èéêëēĕėęě"], [559, "àáâãäåāăą"], [562, "ķĸ"], [563, "òóôõöōŏő"], [571, "ø"], [574, "§"], [580, "ŢŤ"], [586, "£"], [588, "ñùúûüĥħńņňŋũūŭůűų–"], [589, "ð"], [590, "Ŧ"], [593, "µ"], [599, "ŹŻŽ"], [600, "¨¬¯±´¸ÈÉÊË×÷þďĒĔĖĘĚ"], [603, "đ"], [611, "ŚŜŞŠ"], [615, "¥"], [624, "¤"], [627, "€"], [632, "ÝŶŸ"], [641, "Þ"], [642, "ÇĆĈĊČ"], [653, "Ĳ"], [664, "ŔŖŘ"], [670, "¶"], [672, "ÀÁÂÃÄÅĀĂĄ"], [677, "ß"], [678, "Ķ"], [689, "Ď"], [690, "ÙÚÛÜŨŪŬŮŰŲ"], [694, "ÐĐ"], [712, "ÒÓÔÕÖØĜĞĠĢŌŎŐ"], [719, "ÑĤŃŅŇŊ"], [728, "Ħ"], [780, "—"], [788, "©"], [819, "ŵ"], [827, "¾"], [840, "¼"], [863, "½"], [864, "æŉ"], [868, "…"], [876, "→←↑↓"], [910, "œ"], [949, "Ŵ"], [950, "Æ"], [994, "Œ"]]) for (const ch of letters) OTHER.set(ch, width);

const WIDE = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;
const NONE = /[\u200d\ufe0e\ufe0f]|\p{Mn}/u;

/** Width of text at font size px. */
function width(text, px) {
  let units = 0;
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code >= 32 && code < 127) units += ASCII[code - 32];
    else if (OTHER.has(ch)) units += OTHER.get(ch);
    else if (NONE.test(ch)) units += 0;
    else units += WIDE.test(ch) ? 1000 : 600;
  }
  return (units * px) / 1000;
}

module.exports = { width };
