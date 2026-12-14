# KDE Connect for HubDeck

A [HubDeck](https://github.com/Przemotar/hubdeck) plugin that puts your phone on the deck, through
[KDE Connect](https://kdeconnect.kde.org/) on Linux.

| Action | What the key does |
|---|---|
| **Ring my phone** | Press to make the phone ring, even on silent. |
| **Phone battery** | Shows the charge, and "Charging" while plugged in. Turns on (red) when the charge drops below the level you set and the phone isn't charging. |
| **Incoming calls** | Flashes with the caller's name while the phone rings. A missed call stays on the key until you press it. |
| **Send clipboard to phone** | Press to put what you copied on the computer onto the phone's clipboard. |
| **Phone notifications** | Shows how many notifications the phone has and the newest one. Press to dismiss the newest. Set "Only from this app" to e.g. `Messages` for an unread-texts key. |
| **Phone media** | Shows what plays on the phone and is on while it plays. Press to play/pause (or skip). On a knob or the dial, turning sets the phone's media volume or skips tracks. |
| **Away mode** | Press to turn it on or off. While on, when the phone is out of reach for a while (30 seconds by default, so a Wi-Fi dropout doesn't count), HubDeck switches to a profile you name and locks the screen; when the phone is back, it switches back. It stays on across restarts and works while its key is on another page. |
| **Send a text** | Sends a fixed SMS, like "On my way", to one number. Press once to arm it ("Press again to send"), again within 3 seconds to send. |

Every action has a **Phone** setting: the phone's name as KDE Connect shows it, or blank for the
first connected phone.

## The Phone dial

Put **Phone dial** on the dial. It draws the whole round screen:

![The dial's screens: the clock, the weather's skies and its hours and days, picking a place, the phone, a message, a call, and the volume ring](docs/dial.png)

- **A face** while nothing is happening: the clock, the weather, or the phone's battery and
  signal. A badge shows how many messages are waiting.
- **The weather** works like HubDeck's own weather on the dial: the sky of the weather, by day or
  night, moving; **turning** goes through the next 24 hours; **a press** shows today, tomorrow and
  the next three days. A press can instead open the forecast page, refresh, or do the dial's
  usual job; turning can do the dial's usual job too.
- **The weather's city**: type it in the dial's settings, then look at the weather face. If
  several places have that name, the dial asks "Which place?": turn to see them, press to pick.
  The pick is remembered. To pick again, change what you typed; adding the region or country
  narrows the list: `Springfield, Illinois`, `Paris, France`, `Paris, US`.
- **Turning** on the clock and phone faces does the job you pick: the computer's volume, the
  phone's media volume, switching faces, going through messages, or nothing.
- **Pressing** does the job you pick (next face, play/pause, ring the phone), unless messages are
  waiting: then it shows them. With "next face", the press after the weather's three days goes on
  to the next face.
- **A new message** from the phone takes the screen with its app, sender and text. Turn to go
  through all of them; press to dismiss the one shown, on the phone too. A thin ring shows the
  time left before the face comes back (10 seconds by default).
- **A call** takes the screen with the caller's name while the phone rings. A press hides it
  (the phone goes on ringing); a missed call is shown for a moment.
- **Only some apps**: list them, e.g. `Messages, WhatsApp, Discord`, and only those take the dial.
- **Font**: HubDeck's own (IBM Plex Sans), or one a Linux desktop has from the start: Noto Sans,
  Liberation Sans, Noto Serif, Liberation Serif, Noto Sans Mono or Liberation Mono. One the
  computer doesn't have is drawn in HubDeck's own.
- **Motion**: the sky moves and the clock's ring counts seconds. Set it to still pictures if you
  prefer, or if it slows HubDeck down.

The dial holds exactly what the phone still has: a message cleared on the phone leaves the dial.

## What you need

- KDE Connect on the computer, with the phone paired and connected. Made for KDE Plasma; it only
  needs the KDE Connect daemon, so it may work on other desktops too.
- On the phone, the KDE Connect app with the matching permissions: notifications (for
  **Phone notifications**), phone (for **Incoming calls**) and SMS (for **Send a text**).
- Node 22 or later (`sudo dnf install nodejs` on Fedora).
- `busctl`, part of systemd, which Fedora and most distributions already have.
- For away mode's screen lock, `loginctl` (systemd), which KDE's screen locker answers.
- For the dial's computer volume, `wpctl`, part of PipeWire (Fedora has it).
- For the weather face, internet access: it comes from [Open-Meteo](https://open-meteo.com/),
  free and without an account. The city you type and the coordinates of the place picked are
  sent to it; nothing else is. A press set to open the forecast opens a page of meteoblue.com.

## Install

Put this folder into HubDeck's plugins folder and restart HubDeck:

```bash
git clone https://github.com/CatJak/hubdeck-kdeconnect ~/.local/share/dev.hubdeck.app/plugins/kdeconnect
```

The actions then appear under "What should it do?", in a group called **KDE Connect**. To update,
`git pull` in that folder and restart HubDeck.

## What it can't do

- **Answer or mute calls.** KDE Connect itself can't answer calls, and its "Mute Call" button is
  only reachable from its own desktop notification, not by other programs.
- **Search for the city in the settings.** HubDeck's own weather has a search button there; a
  plugin can't add one, so the places are picked on the dial.
- **Know exactly when a call ends.** KDE Connect doesn't announce answered or rejected calls. The
  key stops flashing when KDE Connect closes its call notification, or after a minute at the latest.
- **A double press on the Phone dial.** Don't bind one there: it never runs. HubDeck (0.2.5)
  tells a double press by remembering the first release, and for a plugin's action it forgets that
  release as soon as it has passed it on (`on_input` in its `engine/mod.rs`, `engine/gestures.rs`).
  The plugin only ever gets two separate releases, the same as two quick presses, so it cannot
  tell a double press either: the dial takes it as two presses. Only a change in HubDeck can make
  it work.
- **A hold on the Phone dial** runs what you bound to it, and the dial's press as well: HubDeck
  sends the plugin the same release for both.

## How it works

`plugin.js` talks to the KDE Connect daemon over the D-Bus session bus with `busctl`, listens for
its signals (battery, calls, notifications, phones coming and going) with `busctl monitor`, and
sends texts with `kdeconnect-cli`. `dial.js` draws the dial's screen as SVG, fitting text with the
letter widths of its fonts in `metrics.js`. HubDeck starts it and talks to it over a local
WebSocket; see HubDeck's `docs/PLUGINS.md`. No packages are needed to run it. Away mode is
remembered in `away.json` and the weather places picked in `places.json`, in the plugin's folder.

## Tests

The tests run the plugin against a fake HubDeck and a fake KDE Connect daemon on a private session
bus, so they need no phone. They need `dbus-run-session`, Python 3 and `dbus-next`:

```bash
pip install dbus-next
npm install
npm test
```

## License

MIT
