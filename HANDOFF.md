# Handoff

## Open bug, reported by the owner on the real deck (2026-12-14, version 0.4.2)

**"The dial is broken on the on-press functionality: I cannot see messages or select a city."**

That is everything known. A press on the Phone dial does not do its job on the real HubDeck:
waiting messages are not shown, and the place picker ("Which place?") does not take the pick.
The same presses pass in the fake bench (`npm test`, the steps named "dial: with messages
waiting, a press shows them" and "dial: a name several places have is picked on the dial"), so the
bench does not behave like the real HubDeck here. **Find out how before changing code.**

### Not known yet: ask the owner first

1. Does **turning** work (volume ring on the clock face, hours on the weather face, going through
   the places in "Which place?")? Or is it only the press?
2. Did the dial's press work in **0.3.1** (next face, showing messages)? "Everything passed" at
   0.3.1 was never broken down for the dial.
3. On a press, does the dial show **"That didn't work"**, change for a moment and jump back, or
   do nothing at all?
4. Does a **new message take the dial by itself** when it arrives, without a press?
5. Does the press work on the **clock face** (next face) and fail only on the weather face?
6. Is anything bound to the dial's **hold** or **double press** in the profile?
7. Is **Motion** on? Does setting it to "Still pictures" change anything?

### What to collect from the owner's PC

- HubDeck's log while pressing the dial. The plugin's lines start with
  `plugin io.github.catjak.kdeconnect:`; a press that throws logs `dial: <error>`. Where HubDeck
  writes its log on Linux is **not known**: ask, or have HubDeck started from a terminal.
- Whether HubDeck sees the press at all. Its local API reports every control
  (`{"event":"input","control":"dial","kind":"down"}`, HubDeck's `docs/PLUGINS.md`, "Local API");
  the port and token are in `api-port` and `api-token` in HubDeck's data folder. A ten-line Node
  script that connects and prints these would settle it; it is not written yet.
- The plugin has **no debug logging of what it receives**. The first change should be exactly
  that: log every `keyDown`, `keyUp`, `dialRotate`, `willAppear` and `willDisappear` with its
  context (not the settings' texts), and each change of a dial's mode, behind a setting or an
  environment variable. Then have the owner press the dial once on each face and send the log.

### Guesses, none of them checked

These come from reading HubDeck 0.2.5's source (`app/src-tauri/src/engine/`), not from running it.

- **`willAppear` wipes the dial's state.** The plugin forgets a dial's face, message mode and
  picker position on every `willAppear` (`dials.delete` in `ws.onmessage`). If the real HubDeck
  sends `willAppear` more often than the bench does (after a redraw, a page or profile change, a
  settings save), a press would be undone at once. In the source, `plugins::set_visible` resends
  it only when the control or its settings changed; that was read, not observed.
- **The picture stream.** Since 0.4.0 the plugin sends up to five pictures a second on the
  weather face and one a second on the clock face. Each makes HubDeck redraw all keys
  (`on_plugin` ends in `redraw_keys()`). If that keeps HubDeck's engine busy, presses could be late
  or lost. Question 7 tests this.
- **Gestures.** With a hold or double press bound on the dial, HubDeck decides a plain press only
  after a delay and sends it under the context `dial`, the others as `dial:hold` /
  `dial:double`, which the plugin would treat as different dials.
- **An error in `dialPress`.** It would show "That didn't work" and log `dial: ...`.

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

1. The open bug above: questions to the owner, debug logging, then the fix.
2. The owner runs `TESTING.md` on the real deck.
- Still open: a proper README and which documentation to delete; features that might fit (run a
  phone command, send a link or file, an LED for low battery or a call, a ping key).
