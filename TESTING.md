# To test on the real deck

Versions 0.4.0 to 0.4.3 have only run against the fakes (`npm test`, 59 checks). These need the real
HubDeck, dial and phone. Update first, then restart HubDeck:

```bash
git -C ~/.local/share/dev.hubdeck.app/plugins/kdeconnect pull
```

If something fails, HubDeck's log has the plugin's lines (they start with `plugin
io.github.catjak.kdeconnect:`); start HubDeck from a terminal to see them.

## The debug log (0.4.3: do this first)

0.4.3 fixes nothing; it writes down what the plugin receives. After the update and restart:

1. Check the version is 0.4.3:

   ```bash
   grep '"version"' ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/manifest.json
   ```
2. Start with an empty log:

   ```bash
   rm -f ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
   ```
3. Quit HubDeck and start it again. Then, slowly, a few seconds apart:
   - on the clock face: turn one click, then press once;
   - on the weather face, in "Which place?": turn one click, then press once;
   - wait ten seconds.
4. Send all of it:

   ```bash
   cat ~/.local/share/dev.hubdeck.app/plugins/kdeconnect/debug.log
   ```

Expected: a `started: version 0.4.3` line, a `received willAppear` line for each key and the
dial, and for each turn and press a `received dialRotate` / `received keyDown` line followed by
`dial ...: turn` / `dial ...: press` lines. The log holds no message texts, names or cities.

If the file is missing or empty, the plugin did not start or cannot write there; HubDeck's log
should have the same lines:

```bash
grep -h "io.github.catjak.kdeconnect" ~/.local/share/dev.hubdeck.app/logs/hubdeck*.log | tail -n 200
```

## The dial

**Known broken on the real deck at 0.4.2 (0.4.3 only adds the debug log):** a press does not show waiting messages or pick a
place. See "Open bug" in `HANDOFF.md`; steps 3, 4 and 6 below cannot pass until it is fixed.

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
