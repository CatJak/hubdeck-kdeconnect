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
| **Send a text** | Sends a fixed SMS, like "On my way", to one number. Press once to arm it ("Press again to send"), again within 3 seconds to send. |

Every action has a **Phone** setting: the phone's name as KDE Connect shows it, or blank for the
first connected phone.

## What you need

- KDE Connect on the computer, with the phone paired and connected. Made for KDE Plasma; it only
  needs the KDE Connect daemon, so it may work on other desktops too.
- On the phone, the KDE Connect app with the matching permissions: notifications (for
  **Phone notifications**), phone (for **Incoming calls**) and SMS (for **Send a text**).
- Node 22 or later (`sudo dnf install nodejs` on Fedora).
- `busctl`, part of systemd, which Fedora and most distributions already have.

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
- **Know exactly when a call ends.** KDE Connect doesn't announce answered or rejected calls. The
  key stops flashing when KDE Connect closes its call notification, or after a minute at the latest.

## How it works

`plugin.js` talks to the KDE Connect daemon over the D-Bus session bus with `busctl`, listens for
its signals (battery, calls, notifications, phones coming and going) with `busctl monitor`, and
sends texts with `kdeconnect-cli`. HubDeck starts it and talks to it over a local WebSocket; see
HubDeck's `docs/PLUGINS.md`. No packages are needed to run it.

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
