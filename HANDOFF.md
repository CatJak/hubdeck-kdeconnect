# Handoff

## Cause found in the owner's debug log (2026-12-14, version 0.4.3); fix not written yet

**The plugin gets `keyUp` for every dial press and never `keyDown`.** In the owner's `debug.log`
(00:31 to 00:33 UTC, clock and weather face) every press is one `received keyUp action=dial
context=dial` line; turns arrive as `dialRotate` and work. The plugin acts on `keyDown` only, so a
press does nothing: no messages, no place picked, no next face.

Why HubDeck sends no `keyDown` (read in HubDeck 0.2.5, `engine/mod.rs` `on_input` and
`engine/gestures.rs`, not run): with a **hold or double press bound on the control**, the press
down is held back to wait for the gesture. The release of a plugin action then takes its own
branch, which clears the waiting gesture (`gestures.press(.., false, .., Bound::default())`) and
sends `keyUp`; the tap is never sent. Without a hold or double press bound, `keyDown` goes out at
once. So the source says the owner's profile has `dial:hold` or `dial:double` bound.
**Not confirmed yet**: the owner was asked to look (question 6 was never answered).

Open choices, for the owner:
- the plugin could take a `keyUp` that had no `keyDown` as the press. Then a hold or the second
  press of a double press on the dial would also count as a press, because HubDeck sends the same
  lone `keyUp` for them;
- the bug is HubDeck's (a plugin action with a hold bound never gets its tap); a fix there is in
  `on_input`, in the owner's own repo.

The bench must send what HubDeck sends in that case (`keyUp` alone) and fail before the fix.

Also in the log: `willAppear` comes on every settings edit and forgets the dial's state, as
written; a place search ran on half-typed text (0 found, then 10).

The earlier notes follow.

## Waiting for the owner's debug log (2026-12-14, version 0.4.3)

0.4.3 only adds logging; it fixes nothing. The owner runs "The debug log" at the top of
`TESTING.md` and pastes `debug.log`. **Do not change the dial's behaviour before that log is read.**

### What the owner has said so far

- The clock face shows, and **turning works**. A **press does nothing**.
- On the weather face the dial is stuck in "Which place?": the options show, a press does not
  pick one, so nothing else on that face can be reached.
- Not answered yet: whether the press worked in 0.3.1; whether a press shows "That didn't work";
  whether a new message takes the dial by itself; whether a hold or double press is bound on the
  dial; whether "Still pictures" changes anything.
- HubDeck's log is `~/.local/share/dev.hubdeck.app/logs/hubdeck.log` by its source (`lib.rs`,
  Tauri's log folder); the owner pasted lines in its format but did not confirm the path. The
  excerpt (2026-12-13 19:10 to 19:12) had no plugin lines, "engine busy 1-3 %" with the dial drawn
  3 to 3.7 times a second, and "profiles folder changed: profiles read again" every few seconds.

### What 0.4.3 logs

Always on, to HubDeck's log (`plugin io.github.catjak.kdeconnect: kdeconnect: debug: ...`) and to
`debug.log` in the plugin's folder (emptied when it passes 1 MB; in `.gitignore`):

- every message from HubDeck except `state`: event, action, context, ticks; for the dial its
  settings' choices (face, turn, press...) and only whether the texts are filled in;
- the dial's state before and after each press and turn, which branch a press took, a new message
  taking the dial, the return to idle, `willAppear` forgetting a dial's state;
- place search (count found, failure), a place picked and whether `places.json` was written,
  weather loaded or failed;
- the start (version, Node, pid) and an uncaught error or rejection before the plugin ends
  (file only; the plugin ended on these before too, without a trace).

Once the bug is fixed: put the logging behind a switch or take it out.

### Read in HubDeck 0.2.5's source for this bug (not run)

- A dial press and a turn go the same way: `on_input` -> `fire` -> `plugins::input`
  (`engine/mod.rs`, `engine/plugins.rs`), as `keyDown`/`keyUp` and `dialRotate` under the same
  context. A plugin action also gets `keyUp`.
- Two things change that: a hold or double press bound on the control (`engine/gestures.rs`: the
  plain press is decided at release or later, the others go out as `<id>:hold`, `<id>:double`),
  and the binding's `swapTurns` (`swapped_input`: a plain turn goes out as `keyDown`, turns,
  `keyUp`; a press without turns as `keyDown` and `keyUp` at release).
- Before the binding, `on_input` swallows input while the screens are blanked, the screensaver
  runs, a calibration or game is on, drafts are compared, or a question waits on the deck.
- `check_profiles_folder` runs every 4 s and reloads on any change of the newest `.json` there;
  it redraws, and `set_visible` resends `willAppear` only for a control whose action or settings
  changed. What writes to the owner's profiles folder every few seconds is not known.
- HubDeck logs a plugin's `log` message at info level.

None of this explains a press that does nothing while a turn works. The plugin's own press and
pick code (`dialPress`, `weatherPress`, `pickPlace`) was read again and no fault was found by
reading.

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

Version 0.4.3, committed on `main`. `npm test`: 59 checks pass against the fakes. 0.4.3 is 0.4.2
plus the debug log.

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

- Against the fakes only: everything in 0.4.0 to 0.4.3. The debug lines were seen in the bench's
  output; `debug.log` has not been seen written on the owner's PC.
- Read in HubDeck's source (0.2.5), not run: the font of plugin pictures (and that a picture naming a system font gets it), the `openUrl` message,
  the `place` param falling back to text.
- On real hardware, by the owner, at 0.3.1: all keys except the incoming-calls key.
- Not reached from the build machine: the real Open-Meteo.

## Next

1. The owner's `debug.log`; from it the cause; the bench made to fail the same way; the fix.
2. The owner runs `TESTING.md` on the real deck.
- Still open: a proper README and which documentation to delete; features that might fit (run a
  phone command, send a link or file, an LED for low battery or a call, a ping key).
