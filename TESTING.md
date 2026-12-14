# To test on the real deck

Versions 0.4.0 to 0.4.4 have only run against the fakes (`npm test`, 61 checks). These need the real
HubDeck, dial and phone. Update first, then restart HubDeck:

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/kdeconnect pull
```

If something fails, HubDeck's log has the plugin's lines (they start with `plugin
io.github.catjak.kdeconnect:`); start HubDeck from a terminal to see them.

## The press (0.4.4: do this first)

Until 0.4.3 a press on the Phone dial did nothing when the dial also had a hold or a double press
bound: HubDeck then sends the press as `keyUp` only. 0.4.4 takes that as the press. It has passed
against the fakes only.

1. Check the version is 0.4.4:

   ```bash
   grep '"version"' ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/manifest.json
   ```
2. Start with an empty log:

   ```bash
   rm -f ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
   ```
3. Quit HubDeck and start it again.
4. **Clock face, messages waiting:** press once. Expected: the newest message shows (the press
   acts when you let go). Press again: it is dismissed, on the phone too.
5. **Clock face, no messages:** press once. Expected: the next face.
6. **Weather face, "Which place?":** turn to a place, press once. Expected: its weather.
7. **Hold** the dial. Expected: what you bound to the hold happens, **and** the dial's press too.
   That is a known limit (HubDeck sends the same thing for both), not a new fault.
8. **Double press.** Expected: one press on the dial, not two.

If a step fails, send the log:

```bash
cat ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
```

Each press should have a `received keyUp` line and then `keyUp without keyDown: taken as the
press`. The log holds no message texts, names or cities. If the file is missing:

```bash
grep -h "io.github.catjak.kdeconnect" ~/.local/share/dev.hubdeck.app/logs/hubdeck*.log | tail -n 200
```

## The dial

Do "The press" above first: steps 3, 4 and 6 below need a working press.

1. **Look.** Go through the faces. The text should be in HubDeck's font, centred, and not cut by
   the round edge. If letters run off the edge or lines are cut far too early, say which screen.
   Then set the dial's **Font** to each of the six others (Noto Sans, Liberation Sans, Noto
   Serif, Liberation Serif, Noto Sans Mono, Liberation Mono; a default Fedora 44 has all six).
   Expected: the dial's letters change each time, and still fit. Two things to report:
   - a font that looks the same as "HubDeck's own": HubDeck didn't pick it up;
   - Noto fonts looking thinner than the others: Fedora's Noto fonts are variable-weight files,
     and HubDeck may draw them at their regular weight. The text still fits; say if it bothers.
2. **Motion.** On the weather face the sky should move a few times a second, and the clock's ring
   should count seconds. Watch HubDeck's CPU while it does:

   ```bash
   top -p "$(pgrep -d, -f hubdeck)"
   ```

   If the deck stutters or the CPU is high, set the dial's **Motion** to "Still pictures" and
   compare.
3. **City search.** In the dial's settings type `Springfield` as the city and show the weather
   face. Expected: "Which place?" with a Springfield; turning shows others; a press picks one and
   its weather appears. `places.json` in the plugin's folder then holds it:

   ```bash
   cat ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/places.json
   ```

   If the dial says it can't search, check Open-Meteo answers from your computer:

   ```bash
   curl "https://geocoding-api.open-meteo.com/v1/search?name=Springfield&count=10&language=en&format=json"
   ```
4. **Hours and days.** On the weather face turn the dial: the time and temperature of the next
   hours, up to 23 ahead. Press: today, tomorrow, three days, then the next face.
5. **Open the forecast.** Set "Weather face: a press" to "Opens the forecast" and press: a
   meteoblue.com page for your place should open in the browser. This uses HubDeck's `openUrl`
   message, which its code has but its `docs/PLUGINS.md` doesn't list; if nothing opens, HubDeck's
   log should say `unknown event "openUrl"`.
6. **A message.** Send yourself a text: it takes the dial, with a ring running down; turning goes
   through messages; a press dismisses it on the phone too.
7. **A call.** Call the phone: the dial shows "Incoming call" and the caller, pulsing. A press
   hides it. Let one ring out: "Missed call" for a few seconds.

## The keys

8. **Send a text.** It now runs `kdeconnect-cli --device <id> --send-sms=<text>
   --destination=<number>` (with `=`, so a text starting with `-` works). Send one and check it
   arrives. To try it by hand (`kdeconnect-cli -a --id-only` prints the id):

   ```bash
   kdeconnect-cli --device "$(kdeconnect-cli -a --id-only | head -n1)" --send-sms="test" --destination="+15551234"
   ```
9. **Incoming calls key** (never checked on hardware): it should stop flashing when the call is
   answered. To see what KDE Connect does at that moment, run this, then call and answer:

   ```bash
   busctl --user monitor org.kde.kdeconnect
   ```
