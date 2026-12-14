# Handoff

## The dial's press: works on the real deck, quick presses too, at 0.4.5 (2026-12-14)

The owner at 0.4.5: quick presses all count; **a double press bound on the dial does not run**.
That is what HubDeck's source said (below), now seen on the real deck. The plugin has nothing to
switch off: the binding is in the owner's profiles, for him to take off the dial in HubDeck (two
live profiles have `dial:hold` or `dial:double`). Why it cannot work is in `README.md`, "What it
can't do".

### The cause

The plugin got `keyUp` for every dial press and never `keyDown`, and it acted on `keyDown` only.
Seen in the owner's `debug.log` (0.4.3, 00:31 to 00:33 UTC): every press is one `received keyUp
action=dial context=dial` line; turns arrive as `dialRotate` and work.

Why (read in HubDeck 0.2.5, `engine/mod.rs` `on_input` and `engine/gestures.rs`, not run): on a
control with a **hold or double press bound**, the push waits for the gesture. The release of a
plugin action then takes its own branch, which clears the waiting gesture
(`gestures.press(.., false, .., Bound::default())`) and sends `keyUp`; the tap is never sent.
The owner's two live profiles do have `dial:hold` or `dial:double` (his grep, 2026-12-14).

### The fix (plugin.js, `ws.onmessage`)

On the Phone dial only: a `keyUp` with no `keyDown` before it is the press. A `keyDown` still
acts at once and its `keyUp` is then ignored.

0.4.4 also left out a second lone `keyUp` within 400 ms, to make a double press one press. On
the real dial that made quick presses count now and then (the owner's `debug.log`, 01:50 UTC:
releases 303 ms apart left out, 489 ms apart taken). 0.4.5 has no guard: every release is a
press. The owner's idea ("disable it"); a double press on this dial is two presses.

Known limits, agreed with the owner:
- the press acts at the release, not at the push;
- a **hold** also ends in a lone `keyUp`, so it runs the hold's binding and then the dial's press
  too. The plugin cannot tell: it never sees the push;
- a double press is two presses of the dial. Whether the double press's own binding runs on the
  real deck is not known (see below); the owner may take that binding off the dial.

By the same reading of the source, a double press bound on a plugin's control can never fire in
HubDeck 0.2.5 (the first release clears the state it needs). Seen by the owner at 0.4.5: it does
not run.

The proper fix is in HubDeck (`on_input`: a plugin action with gestures bound should get
`keyDown` and `keyUp` for a real tap, nothing for a hold or double press). Not done; the owner
has to ask for it. With it, the plugin's workaround still behaves.

### The bench

`test/e2e.mjs`: `press()` now sends what HubDeck sends: `keyDown` and `keyUp`, or `keyUp` alone
for the controls in `withGestures` (`h2/dial`, `knobs.4`). With that and 0.4.3's plugin the bench
failed at "dial: a name several places have is picked on the dial", stuck on "Which place?", the
owner's symptom. Two steps are new: two quick presses as lone `keyUp`s are two presses (fails on
0.4.4's guard); a `keyDown`+`keyUp` press counts once. 61 checks.

One step fails now and then, also at 0.4.3 (1 run in 8 here): "timed out waiting for keys.4 to
read "2\nMessages: Bob"". Timing in the bench or in the notification reading: not looked into.

### The debug log is still on

Always on since 0.4.3, to HubDeck's log (`plugin io.github.catjak.kdeconnect: kdeconnect: debug:
...`) and `debug.log` in the plugin's folder (emptied past 1 MB, in `.gitignore`). No message
texts, names or cities. It logs every message from HubDeck except `state`, the dial's state
around each press and turn, place search and pick, weather loads, the start, an uncaught error.
**Once the owner has seen the press work: put it behind a switch or take it out.**

### Also seen in the owner's log

- `willAppear` comes on every settings edit and resets the dial to its face, as written.
- A place search ran on half-typed text (0 found, then 10 for the full name).
- HubDeck's log is `~/.local/share/dev.hubdeck.app/logs/hubdeck.log` by its source; the owner's
  data folder is `/home/crimson/.local/share/dev.hubdeck.app/` (seen in his grep output).
- Still not answered: whether the dial's press worked in 0.3.1; whether "Still pictures" changes
  anything; what rewrites the profiles folder every few seconds ("profiles folder changed").

### Meanwhile, to get the 0.3.1 dial back on the owner's PC

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/kdeconnect checkout 4995ae8
```

and to return to the newest:

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/kdeconnect checkout main
```

(HubDeck restarted after each.)

### When fixing

- Make the bench fail first: extend the fake HubDeck in `test/e2e.mjs` to do what the real one
  turns out to do (resend `willAppear`, send `keyUp`, delay, use other contexts...).
- If the fix cannot be proven in the bench, say so, and write the check into `TESTING.md`.
- Nothing in 0.4.0 to 0.4.2 has been seen working on the real dial. Treat every part of it as
  unproven, not only the press.

## State

Version 0.4.5, committed on `main`. `npm test`: 61 checks pass against the fakes. 0.4.3 added the
debug log, 0.4.4 the press that comes as a lone `keyUp`, 0.4.5 took out its 0.4 s guard.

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

- Against the fakes only: everything in 0.4.0 to 0.4.5.
- On the owner's PC: `debug.log` is written (0.4.3); turning works; the press did not (0.4.3);
  at 0.4.4 the press works: messages, the place picker, the next face (the owner's word and his log);
  at 0.4.5 quick presses all count (the owner's word).
- Read in HubDeck's source (0.2.5), not run: the font of plugin pictures (and that a picture naming a system font gets it), the `openUrl` message,
  the `place` param falling back to text.
- On real hardware, by the owner, at 0.3.1: all keys except the incoming-calls key.
- Not reached from the build machine: the real Open-Meteo.

## Next

1. The debug log goes behind a switch or out (the press is seen working). Then, if he wants it, the fix in HubDeck.
2. The owner runs `TESTING.md` on the real deck.
- Still open: a proper README and which documentation to delete; features that might fit (run a
  phone command, send a link or file, an LED for low battery or a call, a ping key).
