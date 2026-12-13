# Handoff

## State

Version 0.4.2, committed on `main`. `npm test`: 59 checks pass against the fakes.

0.4.0 redesigned the Phone dial:

- The weather face follows HubDeck's own (`weather_dial_svg` in HubDeck's `engine/render.rs`): the
  same skies and words, turning goes through the hours, a press through today, tomorrow and three
  days. Settings `weatherturn`, `weatherpress` and `motion` are new.
- The city is picked on the dial and remembered in `places.json`. HubDeck 0.2.5 turns a plugin's
  `"type": "place"` param into a plain text box (`engine/plugins.rs`), so there is no search
  button in the settings; a HubDeck that maps it would store `Name|lat|lon`, which the plugin
  already takes.
- Text is fitted with the letter widths of IBM Plex Sans SemiBold (`metrics.js`), the font
  HubDeck draws a plugin's picture in.
- 0.4.1, 0.4.2: a **Font** setting on the dial: HubDeck's own, and the six a default Fedora 44
  has (the owner's `fc-list`): Noto Sans, Liberation Sans, Noto Serif, Liberation Serif, Noto Sans
  Mono, Liberation Mono. Each has its width table in `metrics.js`. DejaVu is not on a default
  Fedora, so it is not offered. HubDeck does not tell
  plugins the font picked in its Settings > Screens, so the dial has its own setting.
- A call and a missed call show on the dial; messages have their age, dots and a time-left ring.
- Small fixes: notification updates are read at most a few times a second; control characters
  are left out of pictures; a quick text's number is checked and passed as `--send-sms=`,
  `--destination=`; the `state` answer no longer falls through to the error handler.

## Verified, and how

- Against the fakes only: everything in 0.4.0 to 0.4.2.
- Read in HubDeck's source (0.2.5), not run: the font of plugin pictures (and that a picture naming a system font gets it), the `openUrl` message,
  the `place` param falling back to text.
- On real hardware, by the owner, at 0.3.1: all keys except the incoming-calls key.
- Not reached from the build machine: the real Open-Meteo.

## Next

- The owner runs `TESTING.md` on the real deck.
- Still open: a proper README and which documentation to delete; features that might fit (run a
  phone command, send a link or file, an LED for low battery or a call, a ping key).
